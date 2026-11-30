// OAuth facade regressions (ported from the F001 spike suite), end to end through the Hosting emulator.
// Discovery and the happy-path code exchange are covered by connect.test.ts (@TS001).
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { SignJWT } from 'jose';
import {
  authorizeWith,
  callTool,
  completeAuthorization,
  connectAsOwner,
  deleteEmulatorUser,
  EMULATOR_OWNER_UID,
  exchangeCode,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  randomVerifier,
  refresh,
  registerClient,
  signInWithGoogle,
  startAuthorization,
  type Tokens,
} from './support.js';

test('cuts a client off at refresh once its user is deleted', async () => {
  const clientId = await registerClient();
  const sub = `stranger-${randomBytes(4).toString('hex')}`;
  const { user, idToken } = await signInWithGoogle({ sub, email: `${sub}@bridge.test` });
  const { refresh_token } = (await (await exchangeCode(clientId, await authorizeWith(clientId, idToken))).json()) as Tokens;

  await deleteEmulatorUser(user.uid);
  const response = await refresh(clientId, refresh_token);

  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toBe('invalid_grant');
});

test('rejects an invalid ID token at authorize-complete', async () => {
  const { pending } = await startAuthorization(await registerClient());

  const response = await completeAuthorization(pending, 'not-a-token');

  expect(response.status).toBe(401);
});

test('exchanges an authorization code only once', async () => {
  const clientId = await registerClient();
  const authorization = await authorizeWith(clientId, await ownerIdToken());
  expect((await exchangeCode(clientId, authorization)).status).toBe(200);

  const replay = await exchangeCode(clientId, authorization);

  expect(replay.status).toBe(400);
  expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
});

test('rejects a code exchange with the wrong PKCE verifier', async () => {
  const clientId = await registerClient();
  const { code } = await authorizeWith(clientId, await ownerIdToken());

  const response = await exchangeCode(clientId, { code, codeVerifier: randomVerifier() });

  expect(response.status).toBe(400);
});

test('refreshes into a new working access token (2025-11-25 client)', async () => {
  const { clientId, tokens } = await connectAsOwner();

  const response = await refresh(clientId, tokens.refresh_token);

  expect(response.status).toBe(200);
  const refreshed = (await response.json()) as Tokens;
  expect(await callTool(refreshed.access_token, 'whoami', 'legacy')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});

test('rejects an access token signed with another key', async () => {
  const clientId = await registerClient();
  const forged = await new SignJWT({ typ: 'at', cid: clientId, sub: EMULATOR_OWNER_UID, aud: MCP_URL.href })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(PUBLIC_BASE_URL.href)
    .setExpirationTime('5m')
    .sign(randomBytes(32));

  const response = await postMcp(`Bearer ${forged}`);

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('invalid_token');
});

test('rejects a refresh token used as an access token', async () => {
  const { tokens } = await connectAsOwner();

  const response = await postMcp(`Bearer ${tokens.refresh_token}`);

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('invalid_token');
});
