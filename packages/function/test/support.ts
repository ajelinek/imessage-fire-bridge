// Emulator-suite helpers: an MCP client's OAuth flow (self-registered or by published identity) against
// the Hosting emulator, owner sign-in on the Auth emulator, and the Mac app's /firebase-token exchange and Firebase
// session. Re-exports the Firebase accounts and sessions (emulator-accounts.ts), the Firestore records
// (firestore-records.ts) and the re-signed tokens (token-copies.ts), so tests import them all from here.
// Trimmed from the F001 spike's lib.ts (emulator paths only).
// The Google popup is replaced by posting an emulator Firebase ID token to /authorize-complete.
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'vitest';
import { Client, StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { API_VERSION, API_VERSION_HEADER } from '../src/api-contract.js';
import { EMULATOR_OWNER_UID, ownerIdToken, signInWithFirebaseToken, type FirebaseSession } from './emulator-accounts.js';

export * from './emulator-accounts.js';
export * from './firestore-records.js';
export * from './token-copies.js';

export type Tokens = { access_token: string; refresh_token: string; expires_in: number; token_type: string };
type Authorization = { codeVerifier: string; resource: URL; pending: string; page: Response; html: string };
/** A sign-in code to exchange, and the audience it was asked for (the /mcp resource when absent). */
type CodeGrant = { code: string; codeVerifier: string; resource?: URL };
type Approval = CodeGrant & { redirect: URL };
type TokenEndpointAuthMethod = 'none' | ConfidentialAuthMethod;
export type ConfidentialAuthMethod = 'client_secret_basic' | 'client_secret_post';
/** A self-registered confidential client: its id, and the secret and registration reply the bridge returned once. */
export type ConfidentialClient = {
  clientId: string;
  clientSecret: string;
  registration: Record<string, unknown> & { client_id: string; client_secret: string };
};
/** A connected client: its id, the tokens it was issued, and the sign-in code it exchanged for them. */
export type Connection = { clientId: string; tokens: Tokens; approval: Approval };
/** How post() encodes the body, and any extra request headers. */
type PostOptions = { as?: 'form' | 'json'; headers?: Record<string, string> };
/** A status the consent page renders: its data-state, bold prefix and message. */
type PageStatus = { state: string; prefix: string; message: string };
/** The refusal states the consent page's script runs on: a refused sign-in (for these response statuses)
 * and a disabled account (for this error in the reply; terminal hides the retry button). */
type ConsentPageData = {
  refused?: PageStatus & { statuses: number[] };
  disabled?: PageStatus & { error: string; terminal: boolean };
};
export type McpEra = 'modern' | 'legacy';
/** What a tools/call answers: content, structured content, and isError for a tool error. */
export type ToolResult = Awaited<ReturnType<Client['callTool']>>;
type RecordedMessage = { headers: Headers; body: unknown };
/** One HTTP request a client made, to this address, and the response once it arrived. */
export type HttpExchange = RecordedMessage & { method: string; url: URL; response?: RecordedMessage & { status: number } };

export const PUBLIC_BASE_URL = new URL(process.env['PUBLIC_URL'] ?? 'http://127.0.0.1:5002');
export const MCP_URL = new URL('/mcp', PUBLIC_BASE_URL);
/** Where an unauthenticated MCP call is pointed: the resource metadata, at the root of the public address. */
export const RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL.origin}/.well-known/oauth-protected-resource/mcp`;
/** What a refused reply must not carry: a token issued by /token or a tool result run by /mcp. */
export const ISSUED_OR_RUN = ['access_token', 'refresh_token', 'result'];
/** Where every test client asks to be sent back after sign-in: the address its DCR registration and the Claude fixture declare. */
export const REDIRECT_URI = 'http://127.0.0.1:7777/callback';
export const STATE = 'test-state';
/** The send basis a send the owner asked for names (outbox.create's and send_text's askedBy). */
export const ASKED_BY_OWNER = { kind: 'owner' } as const;
/** The bridge's invalid_grant description for a sign-in code or refresh token once the owner has signed its app out (F004). */
const SIGNED_OUT_DESCRIPTION = 'The owner signed this app out of the bridge. Sign in again.';

/** The URL of a fixture the Hosting emulator serves from hosting/emulator-test/. */
export function emulatorFixture(name: string): string {
  return new URL(`/emulator-test/${name}`, PUBLIC_BASE_URL).href;
}

// Token expiry has one-second resolution, so wait one second past expires_in.
const EXPIRY_MARGIN_MS = 1_000;

/** DCR: registers a public PKCE client (under no name at all when `clientName` is null) and returns its client_id. */
export async function registerClient(clientName: string | null = 'oauth test'): Promise<string> {
  const response = await requestRegistration(clientName);
  if (response.status !== 201) throw new Error(`register failed: ${response.status}`);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** DCR: registers a confidential PKCE client that authenticates this way; returns the bridge's registration reply. */
export async function registerConfidentialClient(authMethod: ConfidentialAuthMethod): Promise<ConfidentialClient> {
  const response = await requestRegistration(`confidential ${authMethod}`, authMethod);
  if (response.status !== 201) throw new Error(`register failed: ${response.status}`);
  const registration = (await response.json()) as ConfidentialClient['registration'];
  return { clientId: registration.client_id, clientSecret: registration.client_secret, registration };
}

/**
 * DCR: POST /register for a PKCE client (public unless an auth method is given; with no client_name when `clientName`
 * is null), returning the bridge's response as is.
 */
export function requestRegistration(clientName: string | null, authMethod: TokenEndpointAuthMethod = 'none'): Promise<Response> {
  return post(
    '/register',
    {
      ...(clientName === null ? {} : { client_name: clientName }),
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
    },
    { as: 'json' },
  );
}

/** GET /authorize with a fresh PKCE pair for this audience (RFC 8707); returns the consent page and its signed pending request. */
export async function startAuthorization(clientId: string, resource = MCP_URL): Promise<Authorization> {
  const codeVerifier = randomVerifier();
  const url = new URL('/authorize', PUBLIC_BASE_URL);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: pkceChallenge(codeVerifier),
    code_challenge_method: 'S256',
    state: STATE,
    resource: resource.href,
  }).toString();
  const page = await fetch(url);
  const html = await page.text();
  return { codeVerifier, resource, pending: pendingRequest(html), page, html };
}

/** The signed pending request a consent page posts on approval; empty when the page carries none. */
export function pendingRequest(html: string): string {
  return html.match(/"pending":"([^"]+)"/)?.[1] ?? '';
}

/** The data the consent page's script runs on, read from the data served in the page. */
export function consentPageData(html: string): ConsentPageData {
  const data = html.match(/const data = (\{.*?\});/)?.[1];
  if (data === undefined) throw new Error('consent page has no script data');
  return JSON.parse(data) as ConsentPageData;
}

/** POST /authorize-complete as the page would after Google sign-in. */
export function completeAuthorization(pending: string, idToken: string): Promise<Response> {
  return post('/authorize-complete', { pending, idToken }, { as: 'json' });
}

/** Runs consent + sign-in for this audience and returns the code from the redirect, plus the PKCE verifier. */
export async function authorizeWith(clientId: string, idToken: string, resource = MCP_URL): Promise<Approval> {
  return approveAuthorization(await startAuthorization(clientId, resource), idToken);
}

/** The owner signs in and approves the request shown on this consent page. */
export async function approveAuthorization({ pending, codeVerifier, resource }: Authorization, idToken: string): Promise<Approval> {
  const redirect = await approvalRedirect(pending, idToken);
  return { code: redirect.searchParams.get('code') ?? '', codeVerifier, resource, redirect };
}

/** The owner approves this pending request; returns the address the browser is sent back to. */
export async function approvalRedirect(pending: string, idToken: string): Promise<URL> {
  const response = await completeAuthorization(pending, idToken);
  if (response.status !== 200) throw new Error(`authorize-complete failed: ${response.status}`);
  return new URL(((await response.json()) as { redirect: string }).redirect);
}

/** POST /token for this code; a client_secret_post client also sends its secret in the body. */
export function exchangeCode(clientId: string, input: CodeGrant, clientSecret?: string): Promise<Response> {
  const body: Record<string, string> = { ...codeGrantBody(input), client_id: clientId };
  if (clientSecret !== undefined) body['client_secret'] = clientSecret;
  return post('/token', body);
}

/** POST /token for this code as a client_secret_basic client: its credentials only in `Authorization: Basic`. */
export function exchangeCodeWithBasicAuth(credentials: string, input: CodeGrant): Promise<Response> {
  return post('/token', codeGrantBody(input), { headers: { authorization: `Basic ${credentials}` } });
}

/** `Authorization: Basic` credentials for a client id and secret (RFC 6749 section 2.3.1 form-encodes both). */
export function basicCredentials(clientId: string, clientSecret: string): string {
  return Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');
}

/** POST /token for the refresh grant; `resource` asks for that audience (RFC 8707). */
export function refresh(clientId: string, refreshToken: string, resource?: URL): Promise<Response> {
  const body: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId };
  if (resource !== undefined) body['resource'] = resource.href;
  return post('/token', body);
}

/** POST /firebase-token as the Mac app does: this bearer token (no Authorization header when absent), and the app's API version. */
export function requestFirebaseToken(accessToken?: string): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (accessToken !== undefined) headers['authorization'] = `Bearer ${accessToken}`;
  return fetch(new URL('/firebase-token', PUBLIC_BASE_URL), { method: 'POST', headers, body: JSON.stringify({ apiVersion: API_VERSION }) });
}

/**
 * The owner-claim session: this access token gets a sign-in token at /firebase-token, as the Mac app asks, that signs in
 * to Firebase as the owner, carrying the owner claim (both expected). The caller closes it.
 */
export async function ownerClaimSession(accessToken: string): Promise<FirebaseSession> {
  const response = await requestFirebaseToken(accessToken);
  expect(response.status).toBe(200);
  const session = await signInWithFirebaseToken(((await response.json()) as { customToken: string }).customToken);
  try {
    expect(session.user.uid).toBe(EMULATOR_OWNER_UID);
    expect((await session.user.getIdTokenResult()).claims['owner']).toBe(true);
    return session;
  } catch (error) {
    await session.close();
    throw error;
  }
}

/** GET /connected-apps as the Mac app does: this bearer token, at the app's API version unless another is given. */
export function requestConnectedApps(accessToken: string, apiVersion = API_VERSION): Promise<Response> {
  return fetch(new URL(`/connected-apps?apiVersion=${apiVersion}`, PUBLIC_BASE_URL), { headers: { authorization: `Bearer ${accessToken}` } });
}

/** POST /connected-apps/revoke as the Mac app's menu does: this bearer token, the record id, and the app's API version unless another is given. */
export function requestRevoke(accessToken: string, id: string, apiVersion = API_VERSION): Promise<Response> {
  return fetch(new URL('/connected-apps/revoke', PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ apiVersion, id }),
  });
}

/**
 * Calls a /trpc procedure as the Mac app does: this bearer token, at the app's API version unless another is given. A
 * query is a GET with its input in the URL; a mutation, a POST of it.
 */
export function requestTrpc(accessToken: string, procedure: string, input: unknown = {}, { query = false, apiVersion = API_VERSION } = {}): Promise<Response> {
  const url = new URL(`/trpc/${procedure}`, PUBLIC_BASE_URL);
  const headers = { authorization: `Bearer ${accessToken}`, [API_VERSION_HEADER]: String(apiVersion) };
  if (!query) return fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(input) });
  url.searchParams.set('input', JSON.stringify(input));
  return fetch(url, { headers });
}

/** The record ids in the connected-apps list the bridge gives the app, as the Mac app lists them. */
export async function listedAppIds(app: Connection): Promise<string[]> {
  const response = await requestConnectedApps(await freshAccessToken(app));
  expect(response.status).toBe(200);
  const { apps } = (await response.json()) as { apps: { id: string }[] };
  return apps.map(({ id }) => id);
}

/** The app revokes the connected app with this record id, as the Mac app's menu does. */
export async function revokeListedApp(app: Connection, id: string): Promise<void> {
  const response = await requestRevoke(await freshAccessToken(app), id);
  expect(response.status).toBe(200);
}

/** The connection's access token after it refreshes its tokens, as the emulator's access tokens outlive few steps (5 s). */
export async function freshAccessToken(connection: Connection): Promise<string> {
  connection.tokens = await refreshTokens(connection.clientId, connection.tokens.refresh_token);
  return connection.tokens.access_token;
}

/** Registers a client and signs the owner in through it: the TS001 flow up to tokens. */
export async function connectAsOwner(): Promise<Connection> {
  return connectWith(await ownerIdToken());
}

/** Registers a client (under this name, if given) and signs in through it with this ID token's account, for this audience, up to tokens. */
export async function connectWith(idToken: string, resource = MCP_URL, clientName?: string): Promise<Connection> {
  const clientId = await registerClient(clientName);
  const approval = await authorizeWith(clientId, idToken, resource);
  return { clientId, tokens: await exchangeForTokens(clientId, approval), approval };
}

/** Exchanges the sign-in code and expects success: the client's tokens. */
export async function exchangeForTokens(clientId: string, input: CodeGrant): Promise<Tokens> {
  const response = await exchangeCode(clientId, input);
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

/** Refreshes and expects success: the client's new tokens. */
export async function refreshTokens(clientId: string, refreshToken: string): Promise<Tokens> {
  const response = await refresh(clientId, refreshToken);
  expect(response.status).toBe(200);
  return (await response.json()) as Tokens;
}

/** Expects the token endpoint's rejection: status 400 with the invalid_grant error. */
export async function expectInvalidGrant(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toBe('invalid_grant');
}

/** Expects the token endpoint's sign-in failure for an app the owner signed out: invalid_grant saying it must sign in again. */
export async function expectSignedOut(response: Response): Promise<void> {
  await expectInvalidGrant(response.clone());
  expect(((await response.json()) as { error_description?: string }).error_description).toBe(SIGNED_OUT_DESCRIPTION);
}

/** Expects a bearer-protected endpoint's not-signed-in refusal: status 401 advertising invalid_token. */
export function expectNotSignedIn(response: Response): void {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('invalid_token');
}

/** Expects a bearer-protected endpoint's refusal of a token the owner revoked: not signed in, saying the owner signed it out. */
export async function expectSignedOutBearer(response: Response): Promise<void> {
  expectNotSignedIn(response);
  expect(((await response.json()) as { error_description?: string }).error_description).toBe(SIGNED_OUT_DESCRIPTION);
}

/** Expects the MCP endpoint's rejection: the not-signed-in refusal, advertising the resource metadata too. */
export function expectInvalidToken(response: Response): void {
  expectNotSignedIn(response);
  expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);
}

/** Waits out the access token's advertised lifetime, then proves the MCP endpoint rejects it. */
export async function expectExpiredAfterLifetime(tokens: Tokens): Promise<void> {
  await sleep(tokens.expires_in * 1_000 + EXPIRY_MARGIN_MS);
  expectInvalidToken(await postMcp(`Bearer ${tokens.access_token}`));
}

/** Calls an MCP tool over Streamable HTTP with a bearer token, on a fresh client of that era: its structured content. */
export async function callTool(accessToken: string, name: string, era: McpEra = 'legacy'): Promise<unknown> {
  return (await callToolResult(accessToken, name, {}, era)).structuredContent;
}

/** Calls an MCP tool with these arguments over Streamable HTTP with a bearer token, on a fresh client of that era: its whole result. */
async function callToolResult(accessToken: string, name: string, args: Record<string, unknown> = {}, era: McpEra = 'legacy'): Promise<ToolResult> {
  const client = await connectMcp(accessToken, { era });
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

/** Calls a tool as this connection, with a fresh access token (the emulator's expire within seconds): its whole result. */
export async function toolResultAs(agent: Connection, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return callToolResult(await freshAccessToken(agent), name, args);
}

/** Calls a read tool as this connection and expects a successful result: its structured content. */
export async function readToolAs(agent: Connection, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await toolResultAs(agent, name, args);
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

/** A tool result's one text content. */
export function toolText(result: ToolResult): string {
  const [first] = result.content as { type: string; text?: string }[];
  expect(first?.type).toBe('text');
  return first?.text ?? '';
}

/** The chatGuids of a read tool result's chats, in order. */
export function chatGuids(result: Record<string, unknown>): string[] {
  return (result['chats'] as { chatGuid: string }[]).map(({ chatGuid }) => chatGuid);
}

/** The messageGuids of a read tool result's messages, in order. */
export function messageGuids(result: Record<string, unknown>): string[] {
  return (result['messages'] as { messageGuid: string }[]).map(({ messageGuid }) => messageGuid);
}

/**
 * Connects an SDK MCP client over Streamable HTTP with a bearer token. `modern` pins protocol 2026-07-28
 * (opens with server/discover); `legacy` runs the 2025-11-25 initialize handshake. `fetch` sees every HTTP request.
 */
export async function connectMcp(accessToken: string, { era = 'legacy', fetch }: { era?: McpEra; fetch?: FetchLike } = {}): Promise<Client> {
  const versionNegotiation = era === 'modern' ? { mode: { pin: '2026-07-28' } } : { mode: 'legacy' as const };
  const client = new Client({ name: 'bridge-test', version: '0.0.0' }, { versionNegotiation });
  const requestInit = { headers: { authorization: `Bearer ${accessToken}` } };
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { requestInit, fetch }));
  return client;
}

/** A fetch that records each HTTP exchange in the order it was sent, with JSON bodies parsed (a GET's reply only when it is JSON). */
export function recordingFetch(): { fetch: FetchLike; exchanges: HttpExchange[] } {
  const exchanges: HttpExchange[] = [];
  async function recordedFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const exchange: HttpExchange = { method: init.method ?? 'GET', url: new URL(url), headers: new Headers(init.headers), body: parseJson(init.body) };
    exchanges.push(exchange);
    const response = await fetch(url, init);
    const readsReply = exchange.method === 'POST' || response.headers.get('content-type')?.includes('application/json');
    const body = readsReply ? await rpcBody(response) : undefined;
    exchange.response = { status: response.status, headers: response.headers, body };
    return response;
  }
  return { fetch: recordedFetch, exchanges };
}

/** POSTs this JSON body (default `{}`) to the MCP endpoint, with this Authorization header if given. */
export function postMcp(authorization?: string, body: unknown = {}): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authorization) headers['authorization'] = authorization;
  return fetch(MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
}

export function randomVerifier(): string {
  return randomBytes(32).toString('base64url');
}

function codeGrantBody({ code, codeVerifier, resource = MCP_URL }: CodeGrant): Record<string, string> {
  return { grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: REDIRECT_URI, resource: resource.href };
}

function post(path: string, body: Record<string, string | string[]>, { as = 'form', headers = {} }: PostOptions = {}): Promise<Response> {
  const isJson = as === 'json';
  return fetch(new URL(path, PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { ...headers, 'content-type': isJson ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: isJson ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString(),
  });
}

function parseJson(body: unknown): unknown {
  return typeof body === 'string' && body ? JSON.parse(body) : undefined;
}

// A POST's JSON-RPC reply, from a clone: a JSON body, or the last message of its event stream (which the
// server closes once the reply is sent). GET streams are never read, as they may stay open.
async function rpcBody(response: Response): Promise<unknown> {
  const text = await response.clone().text();
  if (!response.headers.get('content-type')?.includes('text/event-stream')) return parseJson(text);
  const data = text.split('\n').filter((line) => line.startsWith('data:'));
  return parseJson(data.at(-1)?.slice('data:'.length));
}

function pkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}
