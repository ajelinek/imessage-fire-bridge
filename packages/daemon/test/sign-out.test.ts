// F003 TSM006: when the bridge ends the linked app's sign-in (the owner's account disabled or deleted, or the app's
// registration revoked at the bridge), the app signs out cleanly within one access-token lifetime: the live link
// closes, the Firebase sign-in ends, the Keychain item is deleted, and the menu offers "Sign In…", which starts a new
// browser sign-in. A refresh the bridge answers with any other failure, such as a server error, ends nothing: the app
// retries it as it does when the bridge is unreachable. With a link open, the refresh a locked keychain held, which
// "Unlock Keychain…" runs, signs out the same way when the bridge refuses it, and with plain Signed out, leaving the
// item as it is, when the Keychain no longer holds a usable bridge session. When the Keychain fails to delete the item
// of a sign-in the bridge ended, "Sign In…" still starts a new browser sign-in, over that item. A start from a stored
// sign-in the bridge no longer accepts (@TS017: the owner's account disabled while the app was not running, or the
// stored sign-in expired) signs out the same way, with no browser.
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import {
  deleteClientRecord,
  deleteEmulatorUser,
  disableEmulatorUser,
  EMULATOR_OWNER_UID,
  expiredRefreshToken,
  PUBLIC_BASE_URL,
  restoreEmulatorOwner,
} from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { runProcess, type ProcessResult, type RunProcess } from '../src/keychain.js';
import {
  appItem,
  cancelledUnlockReplay,
  changesTo,
  chooseFromMenu,
  createSendRequest,
  deleteAppItem,
  EMULATOR_TOKEN_LIFETIME_S,
  expectConsentPageShowsAppName,
  expectSendRequestWithinBudget,
  launchApp,
  linkOwner,
  menuActionsShown,
  menuShown,
  readAppItem,
  REALTIME_BUDGET_MS,
  recordOutboxChanges,
  switchableBridge,
  TOKEN_ENDPOINT_PATH,
  withLaunchedApp,
  type LaunchedApp,
  type TestKeychain,
} from './support.js';

/** One row of @TS016's examples: what the bridge is made to do, given the app's registered client id, that ends the sign-in. */
type BridgeEnding = { cause: string; endAtBridge: (clientId: string) => Promise<void> };
/** A way the refresh "Unlock Keychain…" runs with a link open finds the sign-in over, and what the sign-out leaves. */
type HeldRefreshEnding = {
  ending: string;
  detailLine: string;
  /** Puts the ending in place on the keychain the owner signed in on, while the locked keychain holds the refresh. */
  arrange: (keychain: TestKeychain) => Promise<void>;
  /** The item's raw value the sign-out leaves in the Keychain, or undefined when it leaves none. */
  itemLeft: string | undefined;
};
/** One row of @TS017's examples: why the bridge no longer accepts the stored sign-in, put in place while the app is not running. */
type StaleSignIn = { reason: string; arrange: (keychain: TestKeychain) => Promise<void> };

// "Within one access-token lifetime": the emulator bridge's access-token lifetime.
const ONE_LIFETIME_MS = EMULATOR_TOKEN_LIFETIME_S * 1_000;
// A "Sign In…" the owner never finishes times out this soon: long enough to link first, and to register and open the
// consent page after the sign-out.
const SIGN_IN_TIMEOUT_MS = 3_000;
// Linking, one access-token lifetime, the 2 s wait for a send request, and a timed-out "Sign In…" (the suite default is 20 s).
const SIGN_OUT_TEST_TIMEOUT_MS = 30_000;
const OUTAGE_RETRY_MS = 500;
// What a failing bridge answers instead of an OAuth error: a server error.
const SERVER_ERROR_STATUS = 503;
const SIGNED_OUT_DETAIL = 'Sign in to link this Mac to the bridge.';
const BRIDGE_ENDED_DETAIL = 'The bridge ended this sign-in.';
const KEYCHAIN_LOCKED_LINES = ['Needs attention: keychain locked', 'Enter the keychain password when macOS asks.'];
// Not JSON, so the item holds no readable bridge credential.
const UNREADABLE_ITEM_VALUE = 'not a bridge credential';
// The `security` command that deletes a Keychain item (the app's command line starts with it).
const DELETE_COMMAND = 'delete-generic-password';
// What `security` answers when it fails to delete the item for a cause the app does not tell apart (exit 1 stands for
// any such; only errSecItemNotFound, exit 44, is no failure). The app logs the exit status alone, never this output.
const FAILED_DELETE: ProcessResult = { status: 1, stdout: '', stderr: 'security: SecKeychainItemDelete: FAILED-DELETE-OUTPUT' };
const BRIDGE_ENDINGS: BridgeEnding[] = [
  { cause: "the owner's account is disabled", endAtBridge: () => disableEmulatorUser(EMULATOR_OWNER_UID) },
  { cause: "the owner's account is deleted", endAtBridge: () => deleteEmulatorUser(EMULATOR_OWNER_UID) },
  { cause: "the app's registration is revoked at the bridge", endAtBridge: deleteClientRecord },
];
const HELD_REFRESH_ENDINGS: HeldRefreshEnding[] = [
  { ending: "the app's Keychain item has been deleted", detailLine: SIGNED_OUT_DETAIL, arrange: deleteAppItem, itemLeft: undefined },
  {
    ending: "the app's Keychain item holds a value that is not a readable bridge credential",
    detailLine: SIGNED_OUT_DETAIL,
    arrange: (keychain) => appItem(keychain).write(UNREADABLE_ITEM_VALUE),
    itemLeft: UNREADABLE_ITEM_VALUE,
  },
  {
    ending: "the owner's account has been disabled, so the bridge refuses the refresh",
    detailLine: BRIDGE_ENDED_DETAIL,
    arrange: () => disableEmulatorUser(EMULATOR_OWNER_UID),
    itemLeft: undefined,
  },
];
const STALE_SIGN_INS: StaleSignIn[] = [
  { reason: "the owner's account was disabled while the app was not running", arrange: () => disableEmulatorUser(EMULATOR_OWNER_UID) },
  { reason: "the app's stored sign-in has expired", arrange: expireStoredSignIn },
];

test.each(BRIDGE_ENDINGS)(
  'when $cause, the linked app signs out cleanly within one access-token lifetime and can start a new sign-in @TS016 @errorPath',
  async ({ endAtBridge }) => {
    try {
      await withLaunchedApp(
        async (launched, keychain) => {
          const { app, browser } = launched;
          // Given: the bridge on the emulator suite behind its public address, and the app linked as the owner,
          // holding an open send request.
          await linkOwner(launched);
          const opensAfterSignIn = browser.opened.length;
          await expectSendRequestWithinBudget(app);
          const clientId = await registeredClientId(keychain);

          // When <cause>.
          const causedAt = Date.now();
          await endAtBridge(clientId);

          // Then within one access-token lifetime the menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…".
          await waitForMenuLines(app, ['Signed out', BRIDGE_ENDED_DETAIL], ONE_LIFETIME_MS);
          expect(Date.now() - causedAt).toBeLessThan(ONE_LIFETIME_MS);
          expect(menuActionsShown(app)).toEqual(['Sign In…']);
          // And the app is no longer signed in to Firebase.
          // And the app holds no open send requests, and an open send request created after that does not reach it within 2 seconds.
          await expectLinkClosed(app);
          // And the Keychain no longer holds the app's tokens, the sign-out having failed at nothing: the refused refresh
          // is the one failure the app logged.
          expect(await readAppItem(keychain)).toBeUndefined();
          expect(launched.logs.filter((line) => line.includes(' failed'))).toEqual([expect.stringMatching(/^refreshing the bridge session failed: /) as unknown]);
          // And the browser has not been opened.
          expect(browser.opened).toHaveLength(opensAfterSignIn);

          // When the owner chooses "Sign In…" from the menu.
          // Then the menu shows "Signing in…".
          // And the browser is opened once, on the bridge's consent page showing the app's name.
          await expectSignInStartsAgain(launched, opensAfterSignIn);
        },
        { signInTimeoutMs: SIGN_IN_TIMEOUT_MS },
      );
    } finally {
      // The owner account is the suite's: every later test needs it back, enabled.
      await restoreEmulatorOwner();
    }
  },
  SIGN_OUT_TEST_TIMEOUT_MS,
);

test('a bridge-session refresh the bridge answers with a server error keeps the sign-in and the live link, and the app recovers on its own @TS016', async () => {
  // Given: the app linked as the owner, behind a bridge whose token endpoint can answer with a server error.
  const bridge = await switchableBridge();
  await withLaunchedApp(
    async (launched, keychain) => {
      const { app, browser } = launched;
      await linkOwner(launched);
      const opensAfterSignIn = browser.opened.length;

      // When the bridge answers the app's next bridge-session refresh with a server error.
      bridge.failWith(SERVER_ERROR_STATUS, TOKEN_ENDPOINT_PATH);

      // Then within one access-token lifetime the menu shows "Needs attention: bridge unreachable" with the detail "Retrying on its own.".
      await waitForMenuLines(app, ['Needs attention: bridge unreachable', 'Retrying on its own.'], ONE_LIFETIME_MS);
      // And the app is still signed in to Firebase, and the Keychain still holds the app's registration and tokens.
      expect(app.firebaseUser).not.toBeNull();
      expect(Object.keys((await readAppItem(keychain)) ?? {}).sort()).toEqual(['clientInformation', 'tokens']);
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensAfterSignIn);

      // When the token endpoint answers again; then the app refreshes on its own and the menu shows "Linked".
      bridge.answerAgain();
      await waitForMenuLines(app, ['Linked', `Bridge: ${PUBLIC_BASE_URL.host}`], ONE_LIFETIME_MS);
      expect(browser.opened).toHaveLength(opensAfterSignIn);
    },
    { fetch: bridge.fetch, retryDelayMs: OUTAGE_RETRY_MS },
  );
});

test.each(HELD_REFRESH_ENDINGS)(
  'when $ending while a locked keychain holds the linked app\'s refresh, "Unlock Keychain…" signs it out without the browser and "Sign In…" starts a new sign-in @TS016',
  async ({ arrange, detailLine, itemLeft }) => {
    // Given: the keychain unlocked while the owner signs in.
    const replay = cancelledUnlockReplay();
    replay.unlock();
    try {
      await withLaunchedApp(
        async (launched, keychain) => {
          const { app, browser } = launched;
          // And the app linked as the owner, holding an open send request.
          await linkOwner(launched);
          const opensAfterSignIn = browser.opened.length;
          await expectSendRequestWithinBudget(app);
          // And the login keychain locked, with the owner cancelling macOS's prompt, when the next refresh comes due.
          replay.lock();
          await waitForMenuLines(app, KEYCHAIN_LOCKED_LINES, ONE_LIFETIME_MS);
          // And <ending>.
          await arrange(keychain);

          // When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt.
          replay.unlock();
          await chooseFromMenu(app, 'Unlock Keychain…');

          // Then the menu shows "Signed out" with <detail> and the action "Sign In…".
          expect(menuShown(app).lines).toEqual(['Signed out', detailLine]);
          expect(menuActionsShown(app)).toEqual(['Sign In…']);
          // And the live link is closed and the app is no longer signed in to Firebase.
          await expectLinkClosed(app);
          // And the Keychain holds what the sign-out leaves: the unreadable item as it was, otherwise nothing.
          expect(await appItem(keychain).read()).toBe(itemLeft);
          // And the browser has not been opened.
          expect(browser.opened).toHaveLength(opensAfterSignIn);

          // When the owner chooses "Sign In…"; then a new browser sign-in starts.
          await expectSignInStartsAgain(launched, opensAfterSignIn);
        },
        { run: replay.run, signInTimeoutMs: SIGN_IN_TIMEOUT_MS },
      );
    } finally {
      // The owner account is the suite's: every later test needs it back, enabled.
      await restoreEmulatorOwner();
    }
  },
  SIGN_OUT_TEST_TIMEOUT_MS,
);

test(
  'when the Keychain fails to delete the item of a sign-in the bridge ended, "Sign In…" still starts a new browser sign-in and replaces the item @TS016 @errorPath',
  async () => {
    await withLaunchedApp(
      async (launched, keychain) => {
        const { app, browser } = launched;
        // Given: the app linked as the owner, on a Keychain that fails every delete of the app's item.
        await linkOwner(launched);
        const opensAfterSignIn = browser.opened.length;
        const clientId = await registeredClientId(keychain);

        // When the app's registration is revoked at the bridge.
        await deleteClientRecord(clientId);

        // Then within one access-token lifetime the menu shows "Signed out" with the detail "The bridge ended this sign-in.".
        await waitForMenuLines(app, ['Signed out', BRIDGE_ENDED_DETAIL], ONE_LIFETIME_MS);
        expect(menuActionsShown(app)).toEqual(['Sign In…']);
        // And the Keychain item still holds the ended sign-in's registration and tokens, the failed delete logged by
        // its exit status alone.
        expect(Object.keys((await readAppItem(keychain)) ?? {}).sort()).toEqual(['clientInformation', 'tokens']);
        expect(launched.logs.filter((line) => line.startsWith('deleting the Keychain item'))).toEqual([
          `deleting the Keychain item failed: Keychain delete failed (security exit ${FAILED_DELETE.status})`,
        ]);

        // When the owner chooses "Sign In…"; then the menu shows "Signing in…", and the browser is opened once, on the
        // bridge's consent page showing the app's name.
        await expectSignInStartsAgain(launched, opensAfterSignIn);
        // And the item holds only the new sign-in's registration, a new one, in place of the ended sign-in.
        expect(Object.keys((await readAppItem(keychain)) ?? {})).toEqual(['clientInformation']);
        expect(await registeredClientId(keychain)).not.toBe(clientId);
      },
      { run: failEveryDelete, signInTimeoutMs: SIGN_IN_TIMEOUT_MS },
    );
  },
  SIGN_OUT_TEST_TIMEOUT_MS,
);

test.each(STALE_SIGN_INS)(
  'a start from a stored sign-in the bridge no longer accepts, because $reason, shows "Signed out" and opens no browser @TS017 @errorPath',
  async ({ arrange }) => {
    try {
      await withLaunchedApp(async (first, keychain) => {
        // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
        await linkOwner(first);
        await first.app.stop();
        // And <reason>.
        await arrange(keychain);

        // When the app is started.
        const restarted = launchApp(keychain);
        try {
          await restarted.app.start();

          // Then the menu-bar item appears and its menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…".
          expect(menuShown(restarted.app).lines).toEqual(['Signed out', BRIDGE_ENDED_DETAIL]);
          expect(menuActionsShown(restarted.app)).toEqual(['Sign In…']);
          // And the browser has not been opened.
          expect(restarted.browser.opened).toEqual([]);
          // And the app is not signed in to Firebase.
          expect(restarted.app.firebaseUser).toBeNull();
          // And the Keychain no longer holds the app's tokens.
          expect(await readAppItem(keychain)).toBeUndefined();
        } finally {
          await restarted.app.stop();
        }
      });
    } finally {
      // The owner account is the suite's: every later test needs it back, enabled.
      await restoreEmulatorOwner();
    }
  },
);

/**
 * The live link is closed: the app is signed in to Firebase no more and holds no open send requests, and one created
 * now does not reach it within the realtime budget.
 */
async function expectLinkClosed(app: BridgeApp): Promise<void> {
  expect(app.firebaseUser).toBeNull();
  expect(app.openSendRequests.size).toBe(0);
  const changes = recordOutboxChanges(app);
  const request = await createSendRequest();
  await sleep(REALTIME_BUDGET_MS);
  expect(changesTo(changes, request.id)).toEqual([]);
  expect(app.openSendRequests.size).toBe(0);
}

/**
 * The owner chooses "Sign In…": the menu shows "Signing in…", and the browser opens once since its first `opensBefore`
 * pages, on the bridge's consent page showing the app's name. The owner never finishes there, so that sign-in times
 * out and leaves nothing running.
 */
async function expectSignInStartsAgain({ app, browser }: LaunchedApp, opensBefore: number): Promise<void> {
  const signingIn = chooseFromMenu(app, 'Sign In…');
  await waitForMenuLines(app, ['Signing in…', 'Finish in your browser.'], SIGN_IN_TIMEOUT_MS);
  const consentUrl = onlyPageOpenedAfter(browser, opensBefore);
  expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
  expectConsentPageShowsAppName(await (await fetch(consentUrl)).text());
  await expect(signingIn).rejects.toThrow('the browser sign-in timed out');
}

/** The client id of the registration the app keeps in its Keychain item. */
async function registeredClientId(keychain: TestKeychain): Promise<string> {
  const registration = (await readAppItem(keychain))?.['clientInformation'] as { client_id?: string } | undefined;
  if (!registration?.client_id) throw new Error('the Keychain item holds no registration');
  return registration.client_id;
}

/** The app's stored sign-in expires: its item keeps the registration, with a refresh token whose lifetime has passed. */
async function expireStoredSignIn(keychain: TestKeychain): Promise<void> {
  const item = await readAppItem(keychain);
  const tokens = item?.['tokens'] as { refresh_token?: string } | undefined;
  if (!item || !tokens?.refresh_token) throw new Error('the Keychain item holds no refresh token');
  const expired = { ...tokens, refresh_token: await expiredRefreshToken(tokens.refresh_token) };
  await appItem(keychain).write(JSON.stringify({ ...item, tokens: expired }));
}

/** A runner on which every delete of a Keychain item fails (FAILED_DELETE) without starting a process; every other command runs for real. */
function failEveryDelete(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
  return input.startsWith(DELETE_COMMAND) ? Promise.resolve(FAILED_DELETE) : runProcess(command, args, input);
}

/** The one page the browser was asked to open after its first `count`; throws unless there is exactly one. */
function onlyPageOpenedAfter({ opened }: LaunchedApp['browser'], count: number): URL {
  const [page, ...more] = opened.slice(count);
  if (!page || more.length > 0) throw new Error(`the browser was opened ${opened.length - count} times since, not once`);
  return page;
}

/** Resolves once the menu's status and detail lines read `lines`, failing after `timeoutMs`. */
function waitForMenuLines(app: BridgeApp, lines: string[], timeoutMs: number): Promise<void> {
  return vi.waitFor(() => expect(menuShown(app).lines).toEqual(lines), { timeout: timeoutMs, interval: 50 });
}
