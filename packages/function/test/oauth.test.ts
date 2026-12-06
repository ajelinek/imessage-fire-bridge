// OAuth facade regressions (ported from the F001 spike suite, plus the F003 base-URL audience regression), end to end
// through the Hosting emulator.
// Discovery and the happy-path code exchange are covered by connect.test.ts (@TS001); misused codes and
// tokens by misuse.test.ts (@TS008).
import { expect, test } from 'vitest';
import { WEB_CONFIG } from '../src/web-config.js';
import {
  callTool,
  completeAuthorization,
  connectAsOwner,
  consentPageData,
  EMULATOR_OWNER_UID,
  expectInvalidGrant,
  expectNotSignedIn,
  PUBLIC_BASE_URL,
  refresh,
  refreshTokens,
  registerClient,
  requestFirebaseToken,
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

test('the consent page signs in with the web config its Hosting site serves at /__/firebase/init.json, embedding none', async () => {
  const { html } = await startAuthorization(await registerClient());

  expect(html).toContain("fetch('/__/firebase/init.json')");
  expect(consentPageData(html)).not.toHaveProperty('config');
  expect(html).not.toContain(WEB_CONFIG.apiKey);
  // The Hosting emulator serves the demo project's web config there, before the bridge's catch-all rewrite.
  const served = await fetch(new URL('/__/firebase/init.json', PUBLIC_BASE_URL));
  expect(served.status).toBe(200);
  expect(await served.json()).toMatchObject(WEB_CONFIG);
});

test('refreshes into a new working access token (2025-11-25 client)', async () => {
  const { clientId, tokens } = await connectAsOwner();

  const refreshed = await refreshTokens(clientId, tokens.refresh_token);

  expect(await callTool(refreshed.access_token, 'whoami', 'legacy')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});

test("a connector's refresh token cannot be raised to the bridge base URL, so it never opens a Firestore link", async () => {
  // Given a connector signed in for /mcp.
  const { clientId, tokens } = await connectAsOwner();

  // When it refreshes asking for the base-URL audience the Mac app uses, the bridge refuses the grant.
  await expectInvalidGrant(await refresh(clientId, tokens.refresh_token, PUBLIC_BASE_URL));

  // Then every access token it can hold, issued or refreshed, is refused at /firebase-token.
  const refreshed = await refreshTokens(clientId, tokens.refresh_token);
  for (const accessToken of [tokens.access_token, refreshed.access_token]) {
    expectNotSignedIn(await requestFirebaseToken(accessToken));
  }
});
