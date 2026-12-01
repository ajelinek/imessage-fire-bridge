// Assertions the revoke scenarios share (F004): the confirmation alert, a caller the revoke left working, and an access
// token the bridge refuses before it expires. support.ts re-exports this module, so tests import these from there.
import { expect, vi } from 'vitest';
import { callTool, EMULATOR_OWNER_UID, expectInvalidToken, jwtPayload, postMcp, refreshTokens, type Tokens } from '../../function/test/support.js';
import type { AlertStandIn } from './support.js';

/** The revoke's confirmation alert, shown once: this message and detail, with "Revoke" the default and "Cancel" the cancel button. */
export async function expectRevokeAlert(alerts: AlertStandIn, message: string, detail: string): Promise<void> {
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  const [alert] = alerts.shown;
  expect(alert?.message).toBe(message);
  expect(alert?.detail).toBe(detail);
  expect(alert?.buttons).toEqual(['Revoke', 'Cancel']);
  expect(alert?.buttons[alert.defaultId]).toBe('Revoke');
  expect(alert?.buttons[alert.cancelId]).toBe('Cancel');
}

/**
 * The app's next tool call confirms the caller is the owner, made with fresh tokens (the ones from its sign-in may be past
 * the emulator's access-token lifetime): refreshes with this refresh token and returns the new pair.
 */
export async function expectStillWorks(clientId: string, refreshToken: string): Promise<Tokens> {
  const tokens = await refreshTokens(clientId, refreshToken);
  expect(await callTool(tokens.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
  return tokens;
}

/** The app's next tool call, made with this access token (still unexpired), is told to sign in. */
export async function expectRefusedWhileUnexpired(accessToken: string): Promise<void> {
  expectInvalidToken(await postMcp(`Bearer ${accessToken}`));
  expect(Number(jwtPayload(accessToken)['exp']) * 1_000).toBeGreaterThan(Date.now());
}
