// F003 TSM003: once signed in, the app stays linked without the owner signing in again. Quitting keeps the
// credential in the Keychain; starting again (a new app core over the same test keychain, as a relaunch
// would be) refreshes the bridge session from it without the browser and catches up on the outbox. While
// linked, the app refreshes the bridge session on its own before each access token expires, and a refresh
// that cannot reach the bridge keeps the sign-in and the link and is retried until the bridge answers; one whose
// Keychain read is refused because the keychain is locked keeps them too, but waits for "Unlock Keychain…". A start
// while the network or the bridge is down opens no browser, says why in the menu, and links once it is back. A
// start whose stored credential cannot be used (a locked keychain, an unreadable item) opens no browser either,
// keeps the item as it was, and says why in the menu. A refused unlock prompt is never retried on its own: only
// the owner choosing "Unlock Keychain…" asks the Keychain again, and when the item is gone by then it shows Signed
// out without the browser.
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { clientRecords, jwtPayload, PUBLIC_BASE_URL } from '../../function/test/support.js';
import { refreshDelayMs, type AppStatus, type BridgeApp } from '../src/app.js';
import { Keychain, type RunProcess } from '../src/keychain.js';
import type { MenuIcon } from '../src/menu.js';
import {
  APP_KEYCHAIN_ACCOUNT,
  cancelledUnlockReplay,
  changesTo,
  chooseFromMenu,
  createSendRequest,
  deleteAppItem,
  expectSendRequestWithinBudget,
  launchApp,
  linkOwner,
  menuActionsShown,
  menuIconShown,
  menuShown,
  readAppItem,
  recordOutboxChanges,
  switchableBridge,
  type LaunchedApp,
  type SwitchableBridge,
  type TestKeychain,
  withLaunchedApp,
} from './support.js';

/** The bridge session's tokens as the Keychain item holds them. */
type TokenPair = { access_token: string; refresh_token: string };
/** A token pair the Keychain item came to hold, and when the test saw it there. */
type SeenPair = { tokens: TokenPair; at: number };
/** One row of @TS013's examples: the outage a start meets, how it ends, and the menu lines shown meanwhile. */
type StartOutage = {
  outage: string;
  recovery: string;
  statusLine: string;
  detailLine: string;
  begin: (bridge: SwitchableBridge) => void;
  end: (bridge: SwitchableBridge) => void;
};
/** What a row's keychain problem leaves for the start: the runner the app's `security` calls go through, and the item's secrets. */
type ArrangedProblem = { run?: RunProcess; secrets: string[] };
/** One row of @TS014's examples: the keychain problem a start meets, and the menu it shows. */
type UnusableCredential = {
  problem: string;
  statusLine: string;
  detailLine: string;
  action: string;
  icon: MenuIcon;
  /** Puts the problem in place on the keychain the owner signed in on. */
  arrange: (keychain: TestKeychain) => Promise<ArrangedProblem>;
};

// Emulator access tokens live 5 s (emulator-env.mjs): room to wait out one lifetime and the refresh after it.
const REFRESH_WAIT_MS = 10_000;
// Two emulator access-token lifetimes, plus linking and a send request (the suite default is 20 s).
const TWO_LIFETIMES_TIMEOUT_MS = 30_000;
const EMULATOR_TOKEN_LIFETIME_S = 5;
// The bridge's exp counts whole seconds from issue, so a token can expire up to 1 s before its lifetime is up.
const EXP_WHOLE_SECOND_FLOOR_MS = 1_000;
const RECEIVED_AT_MS = 1_700_000_000_000;
// Unquoted, so JSON.parse fails on it and its own message would quote the characters around it.
const CORRUPT_ITEM_TOKEN = 'RTSECRET0123456789';
const CORRUPT_ITEM_VALUE = `{"tokens":{"refresh_token":${CORRUPT_ITEM_TOKEN}}}`;
// Item values that JSON.parse reads but that are not an object, so none can be a bridge credential.
const NON_OBJECT_ITEM_VALUES = ['null', '42', '"signed in"', 'true', '[]'];
// A sign-in these tests expect never to begin times out this soon, so one that does fails the test quickly.
const UNEXPECTED_SIGN_IN_TIMEOUT_MS = 1_000;
// A "Sign In…" the owner never finishes times out this soon: long enough to register and open the consent page.
const SIGN_IN_CHOICE_TIMEOUT_MS = 3_000;
// Shorter runs than this can match ordinary words in an error message.
const TOKEN_FRAGMENT_LENGTH = 4;
// The outage retry delay, shortened from production's so the app retries within the test.
const OUTAGE_RETRY_MS = 500;
// More than one emulator access-token lifetime: a refresh timed by one, or an outage retry armed at its end, has come due.
const PAST_ONE_LIFETIME_MS = EMULATOR_TOKEN_LIFETIME_S * 1_000 + OUTAGE_RETRY_MS;
// The bridge's OAuth token endpoint (its authorization-server metadata's token_endpoint), where a refresh ends.
const TOKEN_ENDPOINT_PATH = '/token';
const START_OUTAGES: StartOutage[] = [
  {
    outage: 'the Mac has no network',
    recovery: 'the network returns',
    statusLine: 'Needs attention: network down',
    detailLine: 'Retrying when the network is back.',
    begin: (bridge) => bridge.dropNetwork(),
    end: (bridge) => bridge.restoreNetwork(),
  },
  {
    outage: 'the bridge has stopped answering',
    recovery: 'the bridge answers again',
    statusLine: 'Needs attention: bridge unreachable',
    detailLine: 'Retrying on its own.',
    begin: (bridge) => bridge.stopAnswering(),
    end: (bridge) => bridge.answerAgain(),
  },
];
const UNUSABLE_CREDENTIALS: UnusableCredential[] = [
  {
    problem: "the login keychain is locked and the owner cancels macOS's prompt to unlock it",
    statusLine: 'Needs attention: keychain locked',
    detailLine: 'Enter the keychain password when macOS asks.',
    action: 'Unlock Keychain…',
    icon: 'attention',
    arrange: async (keychain) => ({ run: cancelledUnlockReplay().run, secrets: Object.values(await storedTokens(keychain)) }),
  },
  {
    problem: "the app's Keychain item holds a value that is not a readable bridge credential",
    statusLine: 'Signed out',
    detailLine: 'Sign in to link this Mac to the bridge.',
    action: 'Sign In…',
    icon: 'outline',
    arrange: async (keychain) => {
      await appItem(keychain).write(CORRUPT_ITEM_VALUE);
      return { secrets: [CORRUPT_ITEM_TOKEN] };
    },
  },
];

test('after the owner quits and the app starts again, it relinks with no browser and catches up on missed send requests @TS005 @happyPath', async () => {
  // Given: the bridge on the emulator suite, and the owner signed in once and the app linked.
  await withLaunchedApp(async (first, keychain) => {
    let restarted: LaunchedApp | undefined;

    try {
      await linkOwner(first);
      const credential = await readAppItem(keychain);
      expect(credential).toMatchObject({
        clientInformation: { client_id: expect.any(String) as unknown },
        tokens: { access_token: expect.any(String) as unknown, refresh_token: expect.any(String) as unknown },
      });

      // When the owner chooses "Quit iMessage Fire Bridge" from the menu.
      await chooseFromMenu(first.app, 'Quit iMessage Fire Bridge');

      // Then the app exits successfully.
      expect(first.exits).toEqual([0]);
      // And the Keychain still holds the app's registration and tokens.
      expect(await readAppItem(keychain)).toEqual(credential);

      // When an open send request is created in the bridge's outbox while the app is not running.
      const request = await createSendRequest();

      // And the app is started again.
      restarted = launchApp(keychain);
      const changes = recordOutboxChanges(restarted.app);
      const published: AppStatus['state'][] = [];
      restarted.app.onStatus((status) => published.push(status.state));
      await restarted.app.start();

      // Then the menu shows "Linked" without the browser being opened (and never said to finish in the browser).
      expect(menuShown(restarted.app).lines[0]).toBe('Linked');
      expect(published).toEqual(['linked']);
      expect(restarted.browser.opened).toEqual([]);

      // And the app holds the send request created while it was not running, exactly once.
      expect(restarted.app.openSendRequests.has(request.id)).toBe(true);
      expect(changesTo(changes, request.id)).toEqual([['added', 'queued']]);
    } finally {
      await restarted?.app.stop();
    }
  });
});

test.each(START_OUTAGES)(
  'a start while $outage opens no browser, says why in the menu, and links on its own once $recovery @TS013 @errorPath',
  async ({ statusLine, detailLine, begin, end }) => {
    // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
    const bridge = await switchableBridge();
    await withLaunchedApp(async (first, keychain) => {
      await linkOwner(first);
      await first.app.stop();
      const credential = await readAppItem(keychain);
      // And the outage.
      begin(bridge);

      // When the app is started.
      const restarted = launchApp(keychain, { fetch: bridge.fetch, isOnline: bridge.isOnline, retryDelayMs: OUTAGE_RETRY_MS });
      try {
        const changes = recordOutboxChanges(restarted.app);
        await restarted.app.start();

        // Then the menu-bar item appears and its menu shows the status line with the detail line (and the attention icon).
        expect(menuShown(restarted.app).lines).toEqual([statusLine, detailLine]);
        expect(menuIconShown(restarted.app)).toBe('attention');
        // And the browser has not been opened.
        expect(restarted.browser.opened).toEqual([]);
        // And the Keychain still holds the app's registration and tokens.
        expect(await readAppItem(keychain)).toEqual(credential);

        // When an open send request is created in the bridge's outbox, and the outage ends.
        const request = await createSendRequest();
        end(bridge);

        // Then the menu shows "Linked" without the browser being opened.
        await waitForStatusLine(restarted.app, 'Linked');
        expect(restarted.browser.opened).toEqual([]);
        // And the app holds the send request created while it could not link, exactly once.
        expect(restarted.app.openSendRequests.has(request.id)).toBe(true);
        expect(changesTo(changes, request.id)).toEqual([['added', 'queued']]);
      } finally {
        await restarted.app.stop();
      }
    });
  },
);

test.each(UNUSABLE_CREDENTIALS)(
  'a start when $problem opens no browser, keeps the stored item, and logs none of it @TS014 @edgePath',
  async ({ statusLine, detailLine, action, icon, arrange }) => {
    // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
    await withLaunchedApp(async (first, keychain) => {
      await linkOwner(first);
      await first.app.stop();
      // And the keychain problem.
      const { run, secrets } = await arrange(keychain);
      const storedValue = await appItem(keychain).read();
      const registrationCount = (await clientRecords()).length;

      // When the app is started.
      const restarted = launchApp(keychain, { run });
      try {
        await restarted.app.start();

        // Then the menu-bar item appears and its menu shows the status line with the detail line.
        expect(menuShown(restarted.app).lines).toEqual([statusLine, detailLine]);
        // And the menu offers the action (with the state's icon).
        expect(menuActionsShown(restarted.app)).toEqual([action]);
        expect(menuIconShown(restarted.app)).toBe(icon);
        // And the browser has not been opened.
        expect(restarted.browser.opened).toEqual([]);
        // And the app has not registered itself with the bridge again.
        expect(await clientRecords()).toHaveLength(registrationCount);
        // And the app's Keychain item is left as it was.
        expect(await appItem(keychain).read()).toBe(storedValue);
        // And no log the app wrote contains any part of the item's value.
        expect(secrets.flatMap((secret) => tokenFragmentsIn(restarted.logs, secret))).toEqual([]);
      } finally {
        await restarted.app.stop();
      }
    });
  },
);

test('after the owner cancels the unlock prompt at start, unlocking through "Unlock Keychain…" links the app with no browser and no new registration @TS021 @errorPath', async () => {
  // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
  await withLaunchedApp(async (first, keychain) => {
    await linkOwner(first);
    await first.app.stop();
    const registrationCount = (await clientRecords()).length;
    // And the login keychain is locked and the owner cancels macOS's prompt to unlock it.
    const replay = cancelledUnlockReplay();

    // When the app is started.
    const restarted = launchApp(keychain, { run: replay.run });
    try {
      await restarted.app.start();

      // Then the menu-bar item appears and its menu shows "Needs attention: keychain locked" with the action "Unlock Keychain…".
      expectKeychainLockedMenu(restarted.app);

      // When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt.
      const readsBeforeChoice = replay.reads();
      replay.unlock();
      await chooseFromMenu(restarted.app, 'Unlock Keychain…');

      // Then the app asks the Keychain once for that choice.
      expect(replay.reads() - readsBeforeChoice).toBe(1);
      // And the menu shows "Linked" without the browser being opened.
      expect(menuShown(restarted.app).lines[0]).toBe('Linked');
      expect(restarted.browser.opened).toEqual([]);
      // And the app has not registered itself with the bridge again.
      expect(await clientRecords()).toHaveLength(registrationCount);
      // And an open send request created now reaches the app within 2 seconds.
      await expectSendRequestWithinBudget(restarted.app);
    } finally {
      await restarted.app.stop();
    }
  });
});

test('after each refused unlock prompt the app never asks the Keychain again on its own, only when the owner chooses "Unlock Keychain…" @TS022 @errorPath', async () => {
  // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
  const bridge = await switchableBridge();
  await withLaunchedApp(async (first, keychain) => {
    await linkOwner(first);
    await first.app.stop();
    const registrationCount = (await clientRecords()).length;
    const storedValue = await appItem(keychain).read();
    // And the login keychain is locked and the owner cancels macOS's prompt to unlock it.
    const replay = cancelledUnlockReplay();

    // When the app is started (with the outage retry shortened, so a retry armed now would come due within the test).
    const restarted = launchApp(keychain, { run: replay.run, fetch: bridge.fetch, isOnline: bridge.isOnline, retryDelayMs: OUTAGE_RETRY_MS });
    try {
      await restarted.app.start();

      // Then the menu-bar item appears and its menu shows "Needs attention: keychain locked".
      expect(menuShown(restarted.app).lines[0]).toBe('Needs attention: keychain locked');
      const readsAtStart = replay.reads();

      // When more than one access-token lifetime passes, and the Mac has no network and then the network returns
      // (half-way, so any re-read on the network's return would also have come due).
      bridge.dropNetwork();
      await sleep(PAST_ONE_LIFETIME_MS / 2);
      bridge.restoreNetwork();
      await sleep(PAST_ONE_LIFETIME_MS / 2);

      // Then the app has not asked the Keychain again since it started.
      expect(replay.reads()).toBe(readsAtStart);
      // And the menu still shows "Needs attention: keychain locked" with the action "Unlock Keychain…".
      expectKeychainLockedMenu(restarted.app);

      // When the owner chooses "Unlock Keychain…" from the menu and cancels macOS's prompt again.
      await chooseFromMenu(restarted.app, 'Unlock Keychain…');

      // Then the app asks the Keychain once for that choice.
      const readsAtChoice = replay.reads();
      expect(readsAtChoice - readsAtStart).toBe(1);
      // And the menu still shows "Needs attention: keychain locked" with the action "Unlock Keychain…".
      expectKeychainLockedMenu(restarted.app);

      // When more than one access-token lifetime passes.
      await sleep(PAST_ONE_LIFETIME_MS);

      // Then the app has not asked the Keychain again since that choice.
      expect(replay.reads()).toBe(readsAtChoice);
      // And the browser has not been opened.
      expect(restarted.browser.opened).toEqual([]);
      // And the app has not registered itself with the bridge again.
      expect(await clientRecords()).toHaveLength(registrationCount);
      // And the app's Keychain item is left as it was.
      expect(await appItem(keychain).read()).toBe(storedValue);
    } finally {
      await restarted.app.stop();
    }
  });
}, TWO_LIFETIMES_TIMEOUT_MS);

test('choosing "Unlock Keychain…" after the app\'s Keychain item is gone shows "Signed out" without opening the browser @TS023 @edgePath', async () => {
  // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
  await withLaunchedApp(async (first, keychain) => {
    await linkOwner(first);
    await first.app.stop();
    const registrationCount = (await clientRecords()).length;
    // And the login keychain is locked and the owner cancels macOS's prompt to unlock it.
    const replay = cancelledUnlockReplay();
    // And the app was started and its menu shows "Needs attention: keychain locked" (with "Sign In…"'s browser
    // sign-in timed out soon, so the one it starts below does not outlive the test).
    const restarted = launchApp(keychain, { run: replay.run, signInTimeoutMs: SIGN_IN_CHOICE_TIMEOUT_MS });
    try {
      await restarted.app.start();
      expect(menuShown(restarted.app).lines[0]).toBe('Needs attention: keychain locked');
      // And the app's item has since been deleted from the Keychain.
      await deleteAppItem(keychain);

      // When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt.
      replay.unlock();
      await chooseFromMenu(restarted.app, 'Unlock Keychain…');

      // Then the menu shows "Signed out" with the detail "Sign in to link this Mac to the bridge." and the action "Sign In…".
      expect(menuShown(restarted.app).lines).toEqual(['Signed out', 'Sign in to link this Mac to the bridge.']);
      expect(menuActionsShown(restarted.app)).toEqual(['Sign In…']);
      // And the browser has not been opened.
      expect(restarted.browser.opened).toEqual([]);
      // And the app has not registered itself with the bridge again.
      expect(await clientRecords()).toHaveLength(registrationCount);

      // When the owner chooses "Sign In…" from the menu.
      const signingIn = chooseFromMenu(restarted.app, 'Sign In…');

      // Then the menu shows "Signing in…".
      const consentUrl = await restarted.browser.firstOpen;
      expect(menuShown(restarted.app).lines[0]).toBe('Signing in…');
      // And the browser is opened once, on the bridge's consent page.
      expect(restarted.browser.opened).toEqual([consentUrl]);
      expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
      // The owner never finishes in the browser, so that sign-in times out and leaves nothing running.
      await expect(signingIn).rejects.toThrow('the browser sign-in timed out');
    } finally {
      await restarted.app.stop();
    }
  });
});

test.each(NON_OBJECT_ITEM_VALUES)(
  'a start over an item holding %s, JSON that is no credential, shows Signed out with no browser and no new registration @TS014',
  async (value) => {
    await withLaunchedApp(
      async ({ app, browser }, keychain) => {
        // Given: the app's Keychain item holds a JSON value that is not an object.
        await appItem(keychain).write(value);
        const registrationCount = (await clientRecords()).length;

        // When the app is started.
        await app.start();

        // Then the menu shows Signed out, the browser has not been opened, and the app has not registered itself.
        expect(menuShown(app).lines).toEqual(['Signed out', 'Sign in to link this Mac to the bridge.']);
        expect(browser.opened).toEqual([]);
        expect(await clientRecords()).toHaveLength(registrationCount);
      },
      { signInTimeoutMs: UNEXPECTED_SIGN_IN_TIMEOUT_MS },
    );
  },
);

test('a stop that lands while a start is still reading an unreadable item leaves the menu-bar item hidden @TS014', async () => {
  await withLaunchedApp(async ({ app }, keychain) => {
    // Given: the app's Keychain item holds a value that is not a readable bridge credential.
    await appItem(keychain).write(CORRUPT_ITEM_VALUE);
    const published: AppStatus['state'][] = [];
    app.onStatus((status) => published.push(status.state));

    // When the app is started, and stopped before that start has read the item.
    const started = app.start();
    await app.stop();
    await started;

    // Then the app publishes no status.
    expect(published).toEqual([]);
  });
});

test('a stop that lands while a start from the Keychain is still linking leaves the app unlinked @TS013', async () => {
  // Given: the bridge on the emulator suite, and the owner signed in once and the app not running.
  await withLaunchedApp(async (first, keychain) => {
    await linkOwner(first);
    await first.app.stop();
    const restarted = launchApp(keychain);
    const published: AppStatus['state'][] = [];
    restarted.app.onStatus((status) => published.push(status.state));

    // When the app is started, and stopped before that start has linked.
    const started = restarted.app.start();
    await restarted.app.stop();
    await started;

    // Then the app never says "Linked" and holds no link.
    expect(published).toEqual([]);
    expect(restarted.app.firebaseUser).toBeNull();
  });
});

test('the app refreshes its bridge session on its own before each access token expires and stays linked @TS006 @happyPath', async () => {
  // Given: the bridge on the emulator suite and the app linked as the owner.
  await withLaunchedApp(async (launched, keychain) => {
    const { app, browser } = launched;
    await linkOwner(launched);
    const opensAfterSignIn = browser.opened.length;
    const linkedPair = await storedTokens(keychain);

    // When the app's current access token nears the end of its lifetime.
    const firstRefresh = await waitForNewTokens(keychain, linkedPair);

    // Then the app has refreshed its bridge session before that access token expired, without the browser being opened.
    expect(firstRefresh.at).toBeLessThan(expiresAtMs(linkedPair));
    expect(browser.opened).toHaveLength(opensAfterSignIn);
    // And the Keychain now holds the new access token and the new refresh token in place of the old ones.
    expect(firstRefresh.tokens.access_token).not.toBe(linkedPair.access_token);
    expect(firstRefresh.tokens.refresh_token).not.toBe(linkedPair.refresh_token);
    // And the menu still shows "Linked".
    expect(menuShown(app).lines[0]).toBe('Linked');

    // When the refreshed access token also nears the end of its lifetime.
    const secondRefresh = await waitForNewTokens(keychain, firstRefresh.tokens);

    // Then the app refreshes again with the newest refresh token (the one the first refresh stored) and stays linked.
    expect(secondRefresh.at).toBeLessThan(expiresAtMs(firstRefresh.tokens));
    expect(secondRefresh.tokens.access_token).not.toBe(firstRefresh.tokens.access_token);
    expect(secondRefresh.tokens.refresh_token).not.toBe(firstRefresh.tokens.refresh_token);
    expect(browser.opened).toHaveLength(opensAfterSignIn);
    expect(menuShown(app).lines[0]).toBe('Linked');

    // And an open send request created after the second refresh reaches the app within 2 seconds.
    await expectSendRequestWithinBudget(app);
  });
}, TWO_LIFETIMES_TIMEOUT_MS);

test('a bridge-session refresh that cannot reach the bridge keeps the sign-in and the live link, and the app recovers on its own @TS012 @errorPath', async () => {
  // Given: the bridge on the emulator suite behind its public address, and the app linked as the owner.
  const bridge = await switchableBridge();
  await withLaunchedApp(
    async (launched, keychain) => {
      const { app, browser } = launched;
      await linkOwner(launched);
      const opensAfterSignIn = browser.opened.length;

      // When the bridge stops answering and the app's next bridge-session refresh comes due.
      bridge.stopAnswering();
      const credential = await readAppItem(keychain);
      const linkedPair = await storedTokens(keychain);
      await waitForStatusLine(app, 'Needs attention: bridge unreachable');

      // Then the menu shows "Needs attention: bridge unreachable" with the detail "Retrying on its own." (and the attention icon).
      expect(menuShown(app).lines).toEqual(['Needs attention: bridge unreachable', 'Retrying on its own.']);
      expect(menuIconShown(app)).toBe('attention');
      // And the Keychain still holds the app's registration and tokens.
      expect(await readAppItem(keychain)).toEqual(credential);
      // And an open send request created now still reaches the app within 2 seconds.
      await expectSendRequestWithinBudget(app);
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensAfterSignIn);

      // When the bridge answers again.
      bridge.answerAgain();

      // Then the app refreshes its bridge session on its own, without the browser being opened.
      const refreshed = await waitForNewTokens(keychain, linkedPair);
      expect(refreshed.tokens.refresh_token).not.toBe(linkedPair.refresh_token);
      expect(browser.opened).toHaveLength(opensAfterSignIn);
      // And the menu shows "Linked".
      await waitForStatusLine(app, 'Linked');
    },
    { fetch: bridge.fetch, retryDelayMs: OUTAGE_RETRY_MS },
  );
});

test('a bridge-session refresh whose token request alone gets no answer also shows the bridge unreachable, and the app recovers on its own @TS012 @errorPath', async () => {
  // Given: the app linked as the owner, behind a bridge whose token endpoint alone can stop answering.
  const bridge = await switchableBridge();
  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      await linkOwner(launched);

      // When the bridge's token endpoint stops answering (its discovery still answers) and the next refresh comes due.
      bridge.stopAnswering(TOKEN_ENDPOINT_PATH);

      // Then the menu shows "Needs attention: bridge unreachable" with the detail "Retrying on its own.".
      await waitForStatusLine(app, 'Needs attention: bridge unreachable');
      expect(menuShown(app).lines).toEqual(['Needs attention: bridge unreachable', 'Retrying on its own.']);

      // When the token endpoint answers again; then the app refreshes on its own and the menu shows "Linked".
      bridge.answerAgain();
      await waitForStatusLine(app, 'Linked');
    },
    { fetch: bridge.fetch, retryDelayMs: OUTAGE_RETRY_MS },
  );
});

test('a bridge-session refresh refused because the keychain is locked keeps the live link and waits for the owner, and "Unlock Keychain…" resumes the refreshes @TS024 @errorPath', async () => {
  // Given: the bridge on the emulator suite behind its public address (with the outage retry shortened, so a retry
  // armed by the refusal would come due within the test), and the keychain unlocked while the owner signs in.
  const bridge = await switchableBridge();
  const replay = cancelledUnlockReplay();
  replay.unlock();
  await withLaunchedApp(
    async (launched, keychain) => {
      const { app, browser } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      const opensAfterSignIn = browser.opened.length;
      // And the login keychain is locked and the owner cancels macOS's prompt to unlock it.
      replay.lock();
      const storedValue = await appItem(keychain).read();
      const lockedPair = await storedTokens(keychain);

      // When the app's next bridge-session refresh comes due.
      await waitForStatusLine(app, 'Needs attention: keychain locked');
      const readsAtRefresh = replay.reads();
      const refreshesAtRefresh = tokenRequestCount(bridge);

      // Then the menu shows "Needs attention: keychain locked" with the detail "Enter the keychain password when macOS asks." and the action "Unlock Keychain…".
      expect(menuShown(app).lines).toEqual(['Needs attention: keychain locked', 'Enter the keychain password when macOS asks.']);
      expect(menuActionsShown(app)).toEqual(['Unlock Keychain…']);
      // And the app is still signed in to Firebase carrying the owner claim.
      expect((await app.firebaseUser?.getIdTokenResult())?.claims['owner']).toBe(true);
      // And an open send request created now still reaches the app within 2 seconds.
      await expectSendRequestWithinBudget(app);
      // And the app's Keychain item is left as it was.
      expect(await appItem(keychain).read()).toBe(storedValue);
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensAfterSignIn);

      // When more than one access-token lifetime passes.
      await sleep(PAST_ONE_LIFETIME_MS);

      // Then the app has not asked the Keychain again since that refresh came due.
      expect(replay.reads()).toBe(readsAtRefresh);
      // And the app has made no bridge-session refresh since that refresh came due.
      expect(tokenRequestCount(bridge)).toBe(refreshesAtRefresh);
      // And the menu still shows "Needs attention: keychain locked".
      expect(menuShown(app).lines[0]).toBe('Needs attention: keychain locked');

      // When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt.
      replay.unlock();
      await chooseFromMenu(app, 'Unlock Keychain…');

      // Then the app refreshes its bridge session (asking the Keychain once for that choice) without the browser being opened.
      expect(replay.reads() - readsAtRefresh).toBe(1);
      expect(tokenRequestCount(bridge) - refreshesAtRefresh).toBe(1);
      expect(browser.opened).toHaveLength(opensAfterSignIn);
      // And the menu shows "Linked".
      expect(menuShown(app).lines[0]).toBe('Linked');
      // And the Keychain now holds the new access token and the new refresh token in place of the old ones.
      const unlockedPair = await storedTokens(keychain);
      expect(unlockedPair.access_token).not.toBe(lockedPair.access_token);
      expect(unlockedPair.refresh_token).not.toBe(lockedPair.refresh_token);

      // When the refreshed access token nears the end of its lifetime.
      const nextRefresh = await waitForNewTokens(keychain, unlockedPair);

      // Then the app refreshes again on its own and stays linked.
      expect(nextRefresh.tokens.refresh_token).not.toBe(unlockedPair.refresh_token);
      expect(menuShown(app).lines[0]).toBe('Linked');
    },
    { run: replay.run, fetch: bridge.fetch, isOnline: bridge.isOnline, retryDelayMs: OUTAGE_RETRY_MS },
  );
}, TWO_LIFETIMES_TIMEOUT_MS);

test('an emulator access token is refreshed at least a second before the earliest expiry it can carry @TS006', () => {
  // Given: 5 s tokens that arrived just now.
  const delay = refreshDelayMs({ expiresInS: EMULATOR_TOKEN_LIFETIME_S, receivedAtMs: RECEIVED_AT_MS, nowMs: RECEIVED_AT_MS });

  // Then the refresh is due 2.5 s after they arrived, 1.5 s before the earliest exp (4 s after issue).
  const earliestExpiryMs = RECEIVED_AT_MS + EMULATOR_TOKEN_LIFETIME_S * 1_000 - EXP_WHOLE_SECOND_FLOOR_MS;
  expect(delay).toBe(2_500);
  expect(earliestExpiryMs - (RECEIVED_AT_MS + delay)).toBeGreaterThanOrEqual(1_000);
});

test('the refresh is counted from when the tokens arrived, not from when it is scheduled, and is never overdue by a negative delay @TS006', () => {
  // Given: 5 s tokens that arrived 1 s before the refresh is scheduled, and others that arrived 3 s before.
  const scheduledLate = refreshDelayMs({ expiresInS: EMULATOR_TOKEN_LIFETIME_S, receivedAtMs: RECEIVED_AT_MS, nowMs: RECEIVED_AT_MS + 1_000 });
  const overdue = refreshDelayMs({ expiresInS: EMULATOR_TOKEN_LIFETIME_S, receivedAtMs: RECEIVED_AT_MS, nowMs: RECEIVED_AT_MS + 3_000 });

  // Then the first is due at the same moment as if scheduled at once, and the overdue one right away.
  expect(scheduledLate).toBe(1_500);
  expect(overdue).toBe(0);
});

test('a production one-hour access token is refreshed half an hour after it arrives @TS006', () => {
  // Given: production's 3600 s tokens that arrived just now; then the refresh is due 30 min before they expire.
  expect(refreshDelayMs({ expiresInS: 3_600, receivedAtMs: RECEIVED_AT_MS, nowMs: RECEIVED_AT_MS })).toBe(1_800_000);
});

/** The app's Keychain item on this test keychain, read and written as the app does (its raw value), through the real `security`. */
function appItem(keychain: TestKeychain): Keychain {
  return new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path });
}

async function storedTokens(keychain: TestKeychain): Promise<TokenPair> {
  const item = await readAppItem(keychain);
  const tokens = item?.['tokens'] as Partial<TokenPair> | undefined;
  if (!tokens?.access_token || !tokens.refresh_token) throw new Error('the Keychain item holds no bridge tokens');
  return { access_token: tokens.access_token, refresh_token: tokens.refresh_token };
}

/** The token pair the Keychain item holds once it no longer holds `previous`, and when that was seen. */
function waitForNewTokens(keychain: TestKeychain, previous: TokenPair): Promise<SeenPair> {
  return vi.waitFor(
    async () => {
      const tokens = await storedTokens(keychain);
      if (tokens.access_token === previous.access_token) throw new Error(`the Keychain still holds the same access token after ${REFRESH_WAIT_MS} ms`);
      return { tokens, at: Date.now() };
    },
    { timeout: REFRESH_WAIT_MS, interval: 100 },
  );
}

/** Resolves once the menu's status line reads `line`; a refresh comes due within one emulator access-token lifetime. */
function waitForStatusLine(app: BridgeApp, line: string): Promise<void> {
  return vi.waitFor(() => expect(menuShown(app).lines[0]).toBe(line), { timeout: REFRESH_WAIT_MS, interval: 50 });
}

/** The menu shows "Needs attention: keychain locked" and offers its one action, "Unlock Keychain…". */
function expectKeychainLockedMenu(app: BridgeApp): void {
  expect(menuShown(app).lines[0]).toBe('Needs attention: keychain locked');
  expect(menuActionsShown(app)).toEqual(['Unlock Keychain…']);
}

/** How many bridge-session refreshes (token requests) the app has sent through this stand-in so far. */
function tokenRequestCount(bridge: SwitchableBridge): number {
  return bridge.calledPaths.filter((path) => path === TOKEN_ENDPOINT_PATH).length;
}

function expiresAtMs({ access_token }: TokenPair): number {
  return Number(jwtPayload(access_token)['exp']) * 1_000;
}

/** The lines holding any run of TOKEN_FRAGMENT_LENGTH characters from `token`. */
function tokenFragmentsIn(lines: string[], token: string): string[] {
  const fragments = Array.from({ length: token.length - TOKEN_FRAGMENT_LENGTH + 1 }, (_, start) => token.slice(start, start + TOKEN_FRAGMENT_LENGTH));
  return lines.filter((line) => fragments.some((fragment) => line.includes(fragment)));
}
