// OAuth facade regressions (ported from the F001 spike suite), end to end through the Hosting emulator.
// Discovery and the happy-path code exchange are covered by connect.test.ts (@TS001); misused codes and
// tokens by misuse.test.ts (@TS008).
import { expect, test } from 'vitest';
import {
  callTool,
  completeAuthorization,
  connectAsOwner,
  consentPageData,
  EMULATOR_OWNER_UID,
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

test('refreshes into a new working access token (2025-11-25 client)', async () => {
  const { clientId, tokens } = await connectAsOwner();

  const refreshed = await refreshTokens(clientId, tokens.refresh_token);

  expect(await callTool(refreshed.access_token, 'whoami', 'legacy')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});
