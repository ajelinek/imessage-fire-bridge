// F001: the OAuth facade and MCP endpoint, end to end through the Hosting emulator rewrite.
// The Google popup is replaced by posting an emulator Firebase ID token to /authorize-complete.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp } from 'firebase/app';
import { GoogleAuthProvider, signInWithCredential, signInWithCustomToken } from 'firebase/auth';
import { collection, getDocs } from 'firebase/firestore';
import { SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { EMULATOR_OWNER_UID, getOwnerIdToken, initClient, publicBaseUrl } from '../src/scripts/lib.js';
import { PROJECT_ID } from '../src/functions/web-config.js';

const base = publicBaseUrl('emulator');
const mcpUrl = new URL('/mcp', base);
const redirectUri = 'http://127.0.0.1:7777/callback';
const owner = initClient('emulator', 'oauth-owner');
const stranger = initClient('emulator', 'oauth-stranger');
const daemon = initClient('emulator', 'oauth-daemon');

type Tokens = { access_token: string; refresh_token: string; expires_in: number };
let clientId: string;
let ownerIdToken: string;
let tokens: Tokens;

beforeAll(async () => {
  ownerIdToken = await getOwnerIdToken('emulator', owner.auth);
  const response = await post('/register', {
    client_name: 'oauth test',
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
  });
  expect(response.status).toBe(201);
  clientId = ((await response.json()) as { client_id: string }).client_id;
});

afterAll(() => Promise.all([owner.app, stranger.app, daemon.app].map((app) => deleteApp(app))));

describe('discovery', () => {
  it('answers an unauthenticated MCP call with 401 and the resource metadata URL', async () => {
    const response = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(`resource_metadata="${base.origin}/.well-known/oauth-protected-resource/mcp"`);
  });

  it('serves protected resource and authorization server metadata at the domain root', async () => {
    const resource = (await (await fetch(new URL('/.well-known/oauth-protected-resource/mcp', base))).json()) as Record<string, unknown>;
    expect(resource['resource']).toBe(mcpUrl.href);
    expect(resource['authorization_servers']).toEqual([base.href]);

    const server = (await (await fetch(new URL('/.well-known/oauth-authorization-server', base))).json()) as Record<string, unknown>;
    expect(server['registration_endpoint']).toBe(new URL('/register', base).href);
    expect(server['code_challenge_methods_supported']).toEqual(['S256']);
    expect(server['client_id_metadata_document_supported']).toBe(true);
  });
});

describe('authorization code flow', () => {
  it('cuts a client off at refresh once its user is deleted', async () => {
    const fakeGoogle = JSON.stringify({ sub: 'oauth-stranger', email: 'stranger@spike.test', email_verified: true });
    const { user } = await signInWithCredential(stranger.auth, GoogleAuthProvider.credential(fakeGoogle));
    const codeVerifier = verifier();
    const code = await authorizeWith(challenge(codeVerifier), await user.getIdToken());
    const issued = await post('/token', { grant_type: 'authorization_code', code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: redirectUri });
    const { refresh_token } = (await issued.json()) as Tokens;

    await deleteEmulatorUser(user.uid);
    const response = await post('/token', { grant_type: 'refresh_token', refresh_token, client_id: clientId });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('rejects an invalid ID token at authorize-complete', async () => {
    const { pending } = await startAuthorization(challenge(verifier()));
    const response = await post('/authorize-complete', { pending, idToken: 'not-a-token' }, 'json');
    expect(response.status).toBe(401);
  });

  it('issues the owner a code that exchanges once for tokens', async () => {
    const codeVerifier = verifier();
    const code = await authorizeAsOwner(challenge(codeVerifier));
    const exchange = { grant_type: 'authorization_code', code, code_verifier: codeVerifier, client_id: clientId, redirect_uri: redirectUri, resource: mcpUrl.href };

    const first = await post('/token', exchange);
    expect(first.status).toBe(200);
    tokens = (await first.json()) as Tokens;
    expect(tokens.refresh_token).toBeTruthy();

    const replay = await post('/token', exchange);
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
  });

  it('rejects a code exchange with the wrong PKCE verifier', async () => {
    const code = await authorizeAsOwner(challenge(verifier()));
    const response = await post('/token', { grant_type: 'authorization_code', code, code_verifier: verifier(), client_id: clientId, redirect_uri: redirectUri });
    expect(response.status).toBe(400);
  });
});

describe('using the tokens', () => {
  it('calls the MCP whoami tool as the owner', async () => {
    const result = await callTool(tokens.access_token, 'whoami');
    expect(result).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
  });

  it('refreshes into a new working access token', async () => {
    const response = await post('/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(response.status).toBe(200);
    const refreshed = (await response.json()) as Tokens;
    expect(await callTool(refreshed.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID });
  });

  it('trades the access token for an owner custom token that can read the outbox', async () => {
    const response = await fetch(new URL('/firebase-token', base), { method: 'POST', headers: { authorization: `Bearer ${tokens.access_token}` } });
    expect(response.status).toBe(200);
    const { customToken } = (await response.json()) as { customToken: string };
    const { user } = await signInWithCustomToken(daemon.auth, customToken);
    expect((await user.getIdTokenResult()).claims['owner']).toBe(true);
    await expect(getDocs(collection(daemon.db, 'outbox'))).resolves.toBeDefined();
  });

  it('rejects a token signed with another key', async () => {
    const forged = await new SignJWT({ typ: 'at', cid: clientId, sub: EMULATOR_OWNER_UID, aud: mcpUrl.href })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(base.href)
      .setExpirationTime('5m')
      .sign(randomBytes(32));
    const response = await fetch(mcpUrl, { method: 'POST', headers: { authorization: `Bearer ${forged}`, 'content-type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(401);
  });

  it('rejects a refresh token used as an access token', async () => {
    const response = await fetch(new URL('/firebase-token', base), { method: 'POST', headers: { authorization: `Bearer ${tokens.refresh_token}` } });
    expect(response.status).toBe(401);
  });
});

async function startAuthorization(codeChallenge: string): Promise<{ pending: string }> {
  const url = new URL('/authorize', base);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state: 'test-state',
    resource: mcpUrl.href,
  }).toString();
  const response = await fetch(url);
  expect(response.status).toBe(200);
  const pending = (await response.text()).match(/"pending":"([^"]+)"/)?.[1];
  expect(pending).toBeTruthy();
  return { pending: pending! };
}

function authorizeAsOwner(codeChallenge: string): Promise<string> {
  return authorizeWith(codeChallenge, ownerIdToken);
}

async function authorizeWith(codeChallenge: string, idToken: string): Promise<string> {
  const { pending } = await startAuthorization(codeChallenge);
  const response = await post('/authorize-complete', { pending, idToken }, 'json');
  expect(response.status).toBe(200);
  const redirect = new URL(((await response.json()) as { redirect: string }).redirect);
  expect(redirect.searchParams.get('state')).toBe('test-state');
  return redirect.searchParams.get('code')!;
}

async function callTool(accessToken: string, name: string): Promise<unknown> {
  const client = new Client({ name: 'oauth-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { authorization: `Bearer ${accessToken}` } } }));
  const result = await client.callTool({ name, arguments: {} });
  await client.close();
  return result.structuredContent;
}

function post(path: string, body: Record<string, string | string[]>, as: 'form' | 'json' = 'form'): Promise<Response> {
  const isJson = as === 'json' || Object.values(body).some(Array.isArray);
  return fetch(new URL(path, base), {
    method: 'POST',
    headers: { 'content-type': isJson ? 'application/json' : 'application/x-www-form-urlencoded' },
    body: isJson ? JSON.stringify(body) : new URLSearchParams(body as Record<string, string>).toString(),
  });
}

async function deleteEmulatorUser(uid: string): Promise<void> {
  const url = `http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:delete`;
  const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ localId: uid }) });
  expect(response.ok).toBe(true);
}

function verifier(): string {
  return randomBytes(32).toString('base64url');
}

function challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}
