// F002 TSM002: a connected client stays connected across real access-token expiries by refreshing, and the
// owner cuts every client off by disabling or deleting their account, end to end through the Hosting emulator.
// The emulator issues short-lived access tokens (scripts/emulator-env.mjs) so expiry is real and observable
// within a test.
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  callTool,
  completeAuthorization,
  connectAsOwner,
  connectWith,
  consentPageData,
  deleteEmulatorUser,
  disableEmulatorUser,
  EMULATOR_OWNER_UID,
  expectExpiredAfterLifetime,
  expectInvalidGrant,
  type GoogleAccount,
  refresh,
  refreshTokens,
  registerClient,
  signInWithGoogle,
  startAuthorization,
  type Tokens,
} from './support.js';

// Two access-token lifetimes must fit in this test's timeout.
const MAX_EMULATOR_TTL_SECONDS = 10;
const TEST_TIMEOUT_MS = 60_000;
// Two connections plus one access-token lifetime must fit in each cut-off row's timeout.
const CUT_OFF_TIMEOUT_MS = 30_000;

// The consent page's disabled-account state, word for word from the chosen consent design: shown when the
// reply's error is account_disabled, and terminal (no retry).
const ACCOUNT_DISABLED = {
  error: 'account_disabled',
  state: 'err',
  prefix: 'Account disabled.',
  message:
    'This Google account is turned off for this bridge, so no app can connect with it. Enable it in the Firebase console (Authentication › Users), then connect again from the app. Nothing was shared.',
  terminal: true,
};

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

test('signing in to a disabled owner account at the consent page is refused and no sign-in code is issued @TS007 @errorPath', async () => {
  // Given a client has registered itself and sent the owner to the consent page, and the owner has
  // signed in with Google (a dedicated account stands for the owner's, as in @TS004).
  const { user, idToken } = await signInWithGoogle(dedicatedOwnerAccount());
  const consent = await startAuthorization(await registerClient());
  expect(consent.page.status).toBe(200);

  // And the owner's account has been disabled.
  await disableEmulatorUser(user.uid);

  // When that Google sign-in is used to approve the client.
  const response = await completeAuthorization(consent.pending, idToken);

  // Then the sign-in is refused, and the consent page, by the data it was served with, tells the owner
  // the account is disabled.
  expect(response.status).toBe(401);
  expect(consentPageData(consent.html).disabled).toEqual(ACCOUNT_DISABLED);

  // And the owner is not returned to the client, and no sign-in code is issued: the reply carries only the error.
  expect(await response.json()).toEqual({ error: ACCOUNT_DISABLED.error });
});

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
  await expectInvalidGrant(await refresh(clientId, tokens.refresh_token));
}
