// F002 TSM002: a connected client stays connected across real access-token expiries by refreshing, and the
// owner cuts every client off by disabling or deleting their account, end to end through the Hosting emulator.
// The emulator issues short-lived access tokens (scripts/emulator-env.mjs) so expiry is real and observable
// within a test.
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  callTool,
  connectAsOwner,
  connectWith,
  deleteEmulatorUser,
  disableEmulatorUser,
  EMULATOR_OWNER_UID,
  expectExpiredAfterLifetime,
  type GoogleAccount,
  refresh,
  refreshTokens,
  signInWithGoogle,
  type Tokens,
} from './support.js';

// Two access-token lifetimes must fit in this test's timeout.
const MAX_EMULATOR_TTL_SECONDS = 10;
const TEST_TIMEOUT_MS = 60_000;
// Two connections plus one access-token lifetime must fit in each cut-off row's timeout.
const CUT_OFF_TIMEOUT_MS = 30_000;

type ConnectedClient = { uid: string; clientId: string; tokens: Tokens };

// On the emulator the lock is the Auth project, so each row's dedicated account stands for the owner's;
// the shared fixed owner account stays untouched for every other test.
const CUT_OFFS = [
  { action: 'disabling', cutOff: disableEmulatorUser },
  { action: 'deleting', cutOff: deleteEmulatorUser },
];

test(
  'a connected client keeps calling tools across expired access tokens without the owner signing in again @TS003 @happyPath',
  async () => {
    // Given a client has connected and the owner has signed in once. This is the only consent page and
    // sign-in in the test: from here on the client only uses the refresh grant and the MCP endpoint.
    const { clientId, tokens: first } = await connectAsOwner();
    expect(first.expires_in).toBeLessThanOrEqual(MAX_EMULATOR_TTL_SECONDS);

    // And the client's access token has expired.
    await expectExpiredAfterLifetime(first);

    // When the client refreshes its sign-in with its refresh token.
    const second = await refreshTokens(clientId, first.refresh_token);

    // Then the client receives a new access token and a new refresh token.
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);

    // And whoami with the new access token confirms the caller is the owner.
    expect(await callTool(second.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });

    // When that access token also expires and the client refreshes with the newest refresh token.
    await expectExpiredAfterLifetime(second);
    const third = await refreshTokens(clientId, second.refresh_token);

    // Then the client again receives working tokens, without the owner seeing consent or sign-in again.
    expect(third.access_token).not.toBe(second.access_token);
    expect(third.refresh_token).not.toBe(second.refresh_token);
    expect(await callTool(third.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
  },
  TEST_TIMEOUT_MS,
);

test.each(CUT_OFFS)(
  'the owner cuts off every connected client by $action their account @TS004 @happyPath',
  async ({ cutOff }) => {
    // Given two clients have connected and the owner has signed in on each.
    const account = dedicatedOwnerAccount();
    const first = await connectAndConfirm(account);
    const second = await connectAndConfirm(account);
    expect(second.uid).toBe(first.uid);
    expect(second.clientId).not.toBe(first.clientId);

    // When the owner's account is disabled or deleted.
    await cutOff(first.uid);

    // Then neither client can refresh its sign-in.
    await expectRefreshRejected(first);
    await expectRefreshRejected(second);

    // And once each client's current access token expires, neither client can call any tool.
    await Promise.all([expectExpiredAfterLifetime(first.tokens), expectExpiredAfterLifetime(second.tokens)]);
  },
  CUT_OFF_TIMEOUT_MS,
);

function dedicatedOwnerAccount(): GoogleAccount {
  const sub = `cut-off-owner-${randomBytes(4).toString('hex')}`;
  return { sub, email: `${sub}@bridge.test` };
}

/** Connects a new client with the account signed in, and confirms whoami answers as that account. */
async function connectAndConfirm(account: GoogleAccount): Promise<ConnectedClient> {
  const { user, idToken } = await signInWithGoogle(account);
  const { clientId, tokens } = await connectWith(idToken);
  expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: user.uid, clientId });
  return { uid: user.uid, clientId, tokens };
}

async function expectRefreshRejected({ clientId, tokens }: ConnectedClient): Promise<void> {
  const response = await refresh(clientId, tokens.refresh_token);
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toBe('invalid_grant');
}
