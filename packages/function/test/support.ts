// Emulator-suite helpers: an MCP client's OAuth flow (self-registered or by published identity) against
// the Hosting emulator, owner sign-in on the Auth emulator, the Mac app's /firebase-token exchange and Firebase
// session, other Firebase clients of the bridge's database (signed out, the owner's Google sign-in, another account's),
// the Auth emulator's accounts, the bridge's client records, outbox and Firestore document writes, and expired refresh
// and access tokens signed with the emulator bridge's key. Trimmed from spike/src/scripts/lib.ts (emulator paths only).
// The Google popup is replaced by posting an emulator Firebase ID token to /authorize-complete.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { expect } from 'vitest';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithCustomToken,
  type Auth,
  type User,
  type UserCredential,
} from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { Client, StreamableHTTPClientTransport, type FetchLike } from '@modelcontextprotocol/client';
import { DEPLOY_DIR } from '../scripts/package.mjs';
import { API_VERSION } from '../src/api-contract.js';
import { BRIDGE_DATABASE_ID, PROJECT_ID, WEB_CONFIG } from '../src/web-config.js';

export type Tokens = { access_token: string; refresh_token: string; expires_in: number; token_type: string };
export type GoogleAccount = { sub: string; email: string };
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
/** A client Firebase app on the emulators, with Firestore on the bridge's database; close() ends it. */
export type BridgeClient = { db: Firestore; close(): Promise<void> };
/** A client Firebase session signed in on the Auth emulator, with Firestore on the bridge's database; close() ends it. */
export type FirebaseSession = BridgeClient & { user: User };
export type McpEra = 'modern' | 'legacy';
type FirestoreFields = Record<string, unknown>;
/** A Firestore REST document: its full resource name, field values and last update time. */
export type FirestoreDocument = { name: string; fields?: FirestoreFields; updateTime: string };
type RecordedMessage = { headers: Headers; body: unknown };
/** One HTTP request a client made, to this address, and the response once it arrived. */
export type HttpExchange = RecordedMessage & { method: string; url: URL; response?: RecordedMessage & { status: number } };

/** Fixed owner UID in the Auth emulator. */
export const EMULATOR_OWNER_UID = 'emulator-owner';
export const PUBLIC_BASE_URL = new URL(process.env['PUBLIC_URL'] ?? 'http://127.0.0.1:5002');
export const MCP_URL = new URL('/mcp', PUBLIC_BASE_URL);
/** Where an unauthenticated MCP call is pointed: the resource metadata, at the root of the public address. */
export const RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL.origin}/.well-known/oauth-protected-resource/mcp`;
/** What a refused reply must not carry: a token issued by /token or a tool result run by /mcp. */
export const ISSUED_OR_RUN = ['access_token', 'refresh_token', 'result'];
/** Where every test client asks to be sent back after sign-in: the address its DCR registration and the Claude fixture declare. */
export const REDIRECT_URI = 'http://127.0.0.1:7777/callback';
export const STATE = 'test-state';
/** The bridge's invalid_grant description for a sign-in code or refresh token once the owner has signed its app out (F004). */
const SIGNED_OUT_DESCRIPTION = 'The owner signed this app out of the bridge. Sign in again.';

/** The URL of a fixture the Hosting emulator serves from hosting/emulator-test/. */
export function emulatorFixture(name: string): string {
  return new URL(`/emulator-test/${name}`, PUBLIC_BASE_URL).href;
}

const AUTH_EMULATOR_URL = 'http://127.0.0.1:9099';
const FIRESTORE_EMULATOR = { host: '127.0.0.1', port: 8080 };
const FIRESTORE_EMULATOR_API = `http://${FIRESTORE_EMULATOR.host}:${FIRESTORE_EMULATOR.port}/v1`;
const FIRESTORE_EMULATOR_DOCUMENTS = `${FIRESTORE_EMULATOR_API}/projects/${PROJECT_ID}/databases/${BRIDGE_DATABASE_ID}/documents`;
// The emulators' admin credential (bypasses security rules): sent as a bearer token to the REST API, and as the mock
// user token of a client Firestore (emulatorApp).
export const EMULATOR_OWNER_TOKEN = 'owner';
const EMULATOR_OWNER_HEADERS = { authorization: `Bearer ${EMULATOR_OWNER_TOKEN}` };
// Documents asked for per page of a listing (the emulator may return fewer, with a token for the next page).
const RECORD_PAGE_SIZE = 1_000;
const AUTH_EMULATOR_ADMIN = `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}`;
const EMULATOR_OWNER_GOOGLE: GoogleAccount = { sub: 'emulator-owner-google', email: 'owner@bridge.test' };
// Token expiry has one-second resolution, so wait one second past expires_in.
const EXPIRY_MARGIN_MS = 1_000;
// How long ago an expired token's lifetime ended: well past any clock skew.
const EXPIRED_FOR_S = 60;
// Where the functions emulator reads the bridge's signing key (emulator-env.mjs writes it), and the key's name there.
const EMULATOR_SECRETS_FILE = join(DEPLOY_DIR, '.secret.local');
const SIGNING_KEY_PREFIX = 'OAUTH_SIGNING_KEY=';
// The bridge signs its codes and tokens with HS256 (src/oauth.ts).
const SIGNING_ALG = 'HS256';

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

/** Calls an MCP tool over Streamable HTTP with a bearer token, on a fresh client of that era. */
export async function callTool(accessToken: string, name: string, era: McpEra = 'legacy'): Promise<unknown> {
  const client = await connectMcp(accessToken, { era });
  try {
    return (await client.callTool({ name, arguments: {} })).structuredContent;
  } finally {
    await client.close();
  }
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

export function postMcp(authorization?: string): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (authorization) headers['authorization'] = authorization;
  return fetch(MCP_URL, { method: 'POST', headers, body: '{}' });
}

/** A Firebase ID token for the owner's Google account on the Auth emulator. */
export async function ownerIdToken(): Promise<string> {
  await ensureEmulatorOwner();
  return (await signInWithGoogle(EMULATOR_OWNER_GOOGLE)).idToken;
}

/** Signs a Google account in on the Auth emulator (creating its user if new). */
export async function signInWithGoogle(account: GoogleAccount): Promise<{ user: User; idToken: string }> {
  const { user, close } = await googleSession(account);
  try {
    return { user, idToken: await user.getIdToken() };
  } finally {
    await close();
  }
}

/** The owner's own Google sign-in, which carries no owner claim (only /firebase-token's sign-in does). */
export async function ownerGoogleSession(): Promise<FirebaseSession> {
  await ensureEmulatorOwner();
  return googleSession(EMULATOR_OWNER_GOOGLE);
}

/**
 * A Google sign-in for another account than the owner's, without the owner claim: an account the test creates through
 * the Auth emulator's admin API, so it controls the UID and can delete it (the deployed bridge also disables sign-up).
 * close() ends the session and deletes the account.
 */
export async function otherAccountSession(): Promise<FirebaseSession> {
  const uid = `other-account-${randomUUID()}`;
  const account = { sub: `${uid}-google`, email: `${uid}@bridge.test` };
  await createGoogleUser(uid, account);
  const session = await googleSession(account).catch(async (error: unknown) => {
    await deleteEmulatorUser(uid);
    throw error;
  });
  return { ...session, close: () => session.close().finally(() => deleteEmulatorUser(uid)) };
}

/** A client of the bridge's database that is not signed in, as anyone could start one with the public web config. */
export function signedOutClient(): BridgeClient {
  const { app, db } = emulatorApp();
  return { db, close: () => deleteApp(app) };
}

export async function deleteEmulatorUser(uid: string): Promise<void> {
  const response = await emulatorAdmin('accounts:delete', { localId: uid });
  if (!response.ok) throw new Error(`auth emulator delete failed: ${response.status}`);
}

export function disableEmulatorUser(uid: string): Promise<void> {
  return setEmulatorUserDisabled(uid, true);
}

/** Puts the fixed owner account back, existing and enabled, after a test disabled or deleted it. */
export async function restoreEmulatorOwner(): Promise<void> {
  await ensureEmulatorOwner();
  await setEmulatorUserDisabled(EMULATOR_OWNER_UID, false);
}

/** The UID of every account in the Auth emulator, in UID order. */
export async function emulatorAccountUids(): Promise<string[]> {
  const response = await emulatorAdmin('accounts:query', { returnUserInfo: true });
  if (!response.ok) throw new Error(`auth emulator query failed: ${response.status}`);
  const { userInfo = [] } = (await response.json()) as { userInfo?: { localId: string }[] };
  return userInfo.map(({ localId }) => localId);
}

/** The bridge's `oauthClients` record for a client id (Firestore REST field values), or undefined if none. */
export function clientRecord(clientId: string): Promise<FirestoreFields | undefined> {
  return firestoreRecord(clientRecordPath(clientId));
}

/** Revokes a client at the bridge: deletes its `oauthClients` record, so the bridge no longer knows the client id. */
export function deleteClientRecord(clientId: string): Promise<void> {
  return deleteFirestoreDocument(`${FIRESTORE_EMULATOR_DOCUMENTS}/${clientRecordPath(clientId)}`);
}

/** Removes an outbox send request a test seeded, so later tests do not see it. */
export function deleteOutboxDocument(id: string): Promise<void> {
  return deleteFirestoreDocument(`${FIRESTORE_EMULATOR_DOCUMENTS}/outbox/${id}`);
}

/** Every `oauthClients` record, as the Firestore emulator lists it (name, fields and update time). */
export function clientRecords(): Promise<FirestoreDocument[]> {
  return collectionDocuments('oauthClients');
}

/** Every document in the bridge's outbox, as the Firestore emulator lists it (name, fields and update time). */
export function outboxDocuments(): Promise<FirestoreDocument[]> {
  return collectionDocuments('outbox');
}

/** Deletes every document in the bridge's outbox, as the Admin SDK would. */
export async function clearOutbox(): Promise<void> {
  await deleteDocuments(await outboxDocuments());
}

/** Writes these fields (Firestore REST field values) into a document as the Admin SDK would, creating it if absent; its other fields are kept. */
export async function writeFirestoreDocument(path: string, fields: FirestoreFields): Promise<void> {
  const mask = Object.keys(fields).map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`);
  const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${path}?${mask.join('&')}`, {
    method: 'PATCH',
    headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!response.ok) throw new Error(`firestore emulator write failed: ${response.status}`);
}

/** Writes these fields (Firestore REST field values) into a client's `oauthClients` record as the Admin SDK would; its other fields are kept. */
export function writeClientRecord(clientId: string, fields: FirestoreFields): Promise<void> {
  return writeFirestoreDocument(clientRecordPath(clientId), fields);
}

/** Deletes every `oauthClients` record, approved or waiting, so a test starts with no connected apps. */
export async function clearClientRecords(): Promise<void> {
  await deleteDocuments(await clientRecords());
}

/** Deletes every self-registration still waiting for its first sign-in (expireAt in the future). */
export async function deletePendingRegistrations(): Promise<void> {
  const now = Date.now();
  await deleteDocuments((await clientRecords()).filter((record) => (timestampMillis(record.fields, 'expireAt') ?? 0) > now));
}

/** The bridge's single-use marker for an authorization code (Firestore REST field values), or undefined if none. */
export function codeMarker(code: string): Promise<FirestoreFields | undefined> {
  return firestoreRecord(`oauthCodes/${jwtPayload(code)['jti']}`);
}

/** A signed token's claims, read without verifying it (tests only inspect what the bridge issued). */
export function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

/**
 * A refresh token with this live one's claims (client, owner, audience, issuer) whose 30-day lifetime has passed,
 * signed with the emulator bridge's own key: the bridge refuses it for its expiry alone. Its errors quote no token or key.
 */
export function expiredRefreshToken(refreshToken: string): Promise<string> {
  return expiredCopy(refreshToken, 'refresh token');
}

/** An access token with this live one's claims whose lifetime has passed, signed as expiredRefreshToken is: refused for its expiry alone. */
export function expiredAccessToken(accessToken: string): Promise<string> {
  return expiredCopy(accessToken, 'access token');
}

/**
 * An access or refresh token with this live one's claims but no `ver`, as the bridge issued before revocation existed
 * (F004), signed with the emulator bridge's own key and good for lifetimeS from now. Its errors quote no token or key.
 */
export function versionlessCopy(liveToken: string, lifetimeS: number): Promise<string> {
  return longLivedCopy(liveToken, lifetimeS, ['ver']);
}

/**
 * A token with this live one's claims (less any dropped), signed with the emulator bridge's own key and good for
 * lifetimeS from now: a test's stand-in for a token that outlives the emulator's 5-second access tokens (F005).
 */
export async function longLivedCopy(liveToken: string, lifetimeS: number, dropped: string[] = []): Promise<string> {
  const { key, claims } = await liveClaims(liveToken, 'token');
  for (const claim of dropped) delete claims[claim];
  return signedCopy(key, claims, nowSeconds(), lifetimeS);
}

/** A Firestore REST timestamp field as epoch milliseconds, or undefined if the field is absent. */
export function timestampMillis(fields: FirestoreFields | undefined, name: string): number | undefined {
  const value = (fields?.[name] as { timestampValue?: string } | undefined)?.timestampValue;
  return value === undefined ? undefined : Date.parse(value);
}

export function randomVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** The id of a client's `oauthClients` record, as the connected-apps list names it: its client id's SHA-256, so CIMD URLs work as document ids. */
export function clientRecordId(clientId: string): string {
  return createHash('sha256').update(clientId).digest('hex');
}

function clientRecordPath(clientId: string): string {
  return `oauthClients/${clientRecordId(clientId)}`;
}

// The key the functions emulator signs the bridge's codes and tokens with, encoded as src/oauth.ts does (the string's bytes).
async function emulatorSigningKey(): Promise<Uint8Array> {
  const line = (await readFile(EMULATOR_SECRETS_FILE, 'utf8')).split('\n').find((entry) => entry.startsWith(SIGNING_KEY_PREFIX));
  if (!line) throw new Error("the functions emulator's .secret.local holds no OAUTH_SIGNING_KEY");
  return new TextEncoder().encode(line.slice(SIGNING_KEY_PREFIX.length));
}

// A live token the bridge issued, re-signed with the bridge's key as if issued long enough ago that its own lifetime has passed.
async function expiredCopy(liveToken: string, kind: string): Promise<string> {
  const { key, claims } = await liveClaims(liveToken, kind);
  // Only the issue and expiry times are replaced; the lifetime stays the live token's own.
  const lifetimeS = (claims.exp ?? 0) - (claims.iat ?? 0);
  return signedCopy(key, claims, nowSeconds() - lifetimeS - EXPIRED_FOR_S, lifetimeS);
}

// A live token the bridge issued: its claims, verified under the emulator bridge's signing key, and that key.
async function liveClaims(liveToken: string, kind: string): Promise<{ key: Uint8Array; claims: JWTPayload }> {
  const key = await emulatorSigningKey();
  // The live token verifying under the key shows the key is the bridge's, so a copy is refused only for what it changes.
  const { payload } = await jwtVerify(liveToken, key, { algorithms: [SIGNING_ALG] }).catch(() => {
    throw new Error(`the app's ${kind} does not verify under the emulator bridge's signing key (wrong key, or already expired)`);
  });
  return { key, claims: payload };
}

// These claims signed with the bridge's key, issued at issuedAtS and expiring lifetimeS later.
function signedCopy(key: Uint8Array, claims: JWTPayload, issuedAtS: number, lifetimeS: number): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: SIGNING_ALG }).setIssuedAt(issuedAtS).setExpirationTime(issuedAtS + lifetimeS).sign(key);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000);
}

/** Every document in this bridge collection, as the Firestore emulator lists it (name, fields and update time), page by page. */
export async function collectionDocuments(collection: string): Promise<FirestoreDocument[]> {
  const documents: FirestoreDocument[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ pageSize: String(RECORD_PAGE_SIZE), ...(pageToken && { pageToken }) });
    const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${collection}?${query}`, { headers: EMULATOR_OWNER_HEADERS });
    if (!response.ok) throw new Error(`firestore emulator list failed: ${response.status}`);
    const page = (await response.json()) as { documents?: FirestoreDocument[]; nextPageToken?: string };
    documents.push(...(page.documents ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return documents;
}

/** Deletes these documents as the Admin SDK would. */
export async function deleteDocuments(documents: FirestoreDocument[]): Promise<void> {
  for (const { name } of documents) await deleteFirestoreDocument(`${FIRESTORE_EMULATOR_API}/${name}`);
}

async function deleteFirestoreDocument(url: string): Promise<void> {
  const response = await fetch(url, { method: 'DELETE', headers: EMULATOR_OWNER_HEADERS });
  if (!response.ok) throw new Error(`firestore emulator delete failed: ${response.status}`);
}

async function firestoreRecord(path: string): Promise<FirestoreFields | undefined> {
  const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${path}`, { headers: EMULATOR_OWNER_HEADERS });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`firestore emulator read failed: ${response.status}`);
  return ((await response.json()) as { fields?: FirestoreFields }).fields ?? {};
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

// The Auth emulator gives IdP users random UIDs, so pre-create the owner with a fixed UID and a
// linked google.com identity; the fake Google credential then signs in as that user.
function ensureEmulatorOwner(): Promise<void> {
  return createGoogleUser(EMULATOR_OWNER_UID, EMULATOR_OWNER_GOOGLE);
}

// Creates a user with this UID and a linked google.com identity through the Auth emulator's admin API, so the test
// controls its UID and can delete it (the deployed bridge also disables sign-up).
async function createGoogleUser(uid: string, { sub, email }: GoogleAccount): Promise<void> {
  const users = [{ localId: uid, email, emailVerified: true, providerUserInfo: [{ providerId: 'google.com', rawId: sub, email }] }];
  const response = await emulatorAdmin('accounts:batchCreate', { users });
  if (!response.ok) throw new Error(`auth emulator batchCreate failed: ${response.status}`);
}

// Signs a Google account in on the Auth emulator with the fake Google credential, keeping the session open.
function googleSession(account: GoogleAccount): Promise<FirebaseSession> {
  const credential = GoogleAuthProvider.credential(JSON.stringify({ ...account, email_verified: true }));
  return emulatorSession((auth) => signInWithCredential(auth, credential));
}

// Signs in with a custom token from /firebase-token, as the Mac app does, keeping the session open.
function signInWithFirebaseToken(customToken: string): Promise<FirebaseSession> {
  return emulatorSession((auth) => signInWithCustomToken(auth, customToken));
}

// A client Firebase session signed in by this step on a fresh app; the app is deleted if the sign-in fails.
async function emulatorSession(signIn: (auth: Auth) => Promise<UserCredential>): Promise<FirebaseSession> {
  const { app, auth, db } = emulatorApp();
  try {
    const { user } = await signIn(auth);
    return { user, db, close: () => deleteApp(app) };
  } catch (error) {
    await deleteApp(app);
    throw error;
  }
}

// A client Firebase app on the Auth emulator, with Firestore on the bridge's database, uniquely named so sign-ins never
// share state; the caller owns its lifetime and deletes it. Given a mock user token (EMULATOR_OWNER_TOKEN for an
// administrator), Firestore sends it as that user.
export function emulatorApp(mockUserToken?: string): { app: FirebaseApp; auth: Auth; db: Firestore } {
  const app = initializeApp(WEB_CONFIG, `test-${randomUUID()}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, AUTH_EMULATOR_URL, { disableWarnings: true });
  const db = getFirestore(app, BRIDGE_DATABASE_ID);
  connectFirestoreEmulator(db, FIRESTORE_EMULATOR.host, FIRESTORE_EMULATOR.port, mockUserToken === undefined ? {} : { mockUserToken });
  return { app, auth, db };
}

async function setEmulatorUserDisabled(uid: string, disabled: boolean): Promise<void> {
  const response = await emulatorAdmin('accounts:update', { localId: uid, disableUser: disabled });
  if (!response.ok) throw new Error(`auth emulator ${disabled ? 'disable' : 'enable'} failed: ${response.status}`);
}

function emulatorAdmin(method: string, body: unknown): Promise<Response> {
  return fetch(`${AUTH_EMULATOR_ADMIN}/${method}`, {
    method: 'POST',
    headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
