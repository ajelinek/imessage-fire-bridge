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
  consentPageData,
  EMULATOR_OWNER_UID,
  exchangeCode,
  expectInvalidGrant,
  expectInvalidToken,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  randomVerifier,
  refreshTokens,
  registerClient,
  startAuthorization,
} from './support.js';

// The consent page's refusal state, word for word from the chosen consent design.
const NOT_APPROVED = { state: 'err', prefix: 'Not approved.', message: "That Google account isn't this bridge's owner. Nothing was shared." };

test('rejects an invalid ID token at authorize-complete, and the consent page shows it as not approved', async () => {
  const { pending, html } = await startAuthorization(await registerClient());

  const response = await completeAuthorization(pending, 'not-a-token');

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'invalid_token' });
  const { refused } = consentPageData(html);
  expect(refused?.statuses).toContain(response.status);
  expect(refused).toMatchObject(NOT_APPROVED);
});

test('exchanges an authorization code only once', async () => {
  const clientId = await registerClient();
  const authorization = await authorizeWith(clientId, await ownerIdToken());
  expect((await exchangeCode(clientId, authorization)).status).toBe(200);

  const replay = await exchangeCode(clientId, authorization);

  await expectInvalidGrant(replay);
});

test('rejects a code exchange with the wrong PKCE verifier', async () => {
  const clientId = await registerClient();
  const { code } = await authorizeWith(clientId, await ownerIdToken());

  const response = await exchangeCode(clientId, { code, codeVerifier: randomVerifier() });

  expect(response.status).toBe(400);
});

test('refreshes into a new working access token (2025-11-25 client)', async () => {
  const { clientId, tokens } = await connectAsOwner();

  const refreshed = await refreshTokens(clientId, tokens.refresh_token);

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

  expectInvalidToken(response);
});

test('rejects a refresh token used as an access token', async () => {
  const { tokens } = await connectAsOwner();

  const response = await postMcp(`Bearer ${tokens.refresh_token}`);

  expectInvalidToken(response);
});
