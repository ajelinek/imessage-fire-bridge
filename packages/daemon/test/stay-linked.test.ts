// F003 TSM003: once signed in, the app stays linked without the owner signing in again. Quitting keeps the
// credential in the Keychain; starting again (a new app core over the same test keychain, as a relaunch
// would be) refreshes the bridge session from it without the browser and catches up on the outbox. While
// linked, the app refreshes the bridge session on its own before each access token expires.
import { expect, test, vi } from 'vitest';
import { jwtPayload } from '../../function/test/support.js';
import { refreshDelayMs, type AppStatus } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { Keychain } from '../src/keychain.js';
import {
  chooseFromMenu,
  createSendRequest,
  createTestKeychain,
  deleteTestKeychain,
  expectSendRequestWithinBudget,
  launchApp,
  linkOwner,
  menuShown,
  readAppItem,
  recordOutboxChanges,
  type LaunchedApp,
  type TestKeychain,
} from './support.js';

/** The bridge session's tokens as the Keychain item holds them. */
type TokenPair = { access_token: string; refresh_token: string };
/** A token pair the Keychain item came to hold, and when the test saw it there. */
type SeenPair = { tokens: TokenPair; at: number };

// Emulator access tokens live 5 s (emulator-env.mjs): room to wait out one lifetime and the refresh after it.
const REFRESH_WAIT_MS = 10_000;
// Two emulator access-token lifetimes, plus linking and the send request (the suite default is 20 s).
const TWO_REFRESHES_TIMEOUT_MS = 30_000;
const EMULATOR_TOKEN_LIFETIME_S = 5;
// The bridge's exp counts whole seconds from issue, so a token can expire up to 1 s before its lifetime is up.
const EXP_WHOLE_SECOND_FLOOR_MS = 1_000;
const RECEIVED_AT_MS = 1_700_000_000_000;
// Unquoted, so JSON.parse fails on it and its own message would quote the characters around it.
const CORRUPT_ITEM_TOKEN = 'RTSECRET0123456789';
// Shorter runs than this can match ordinary words in an error message.
const TOKEN_FRAGMENT_LENGTH = 4;

test('after the owner quits and the app starts again, it relinks with no browser and catches up on missed send requests @TS005 @happyPath', async () => {
  // Given: the bridge on the emulator suite, and the owner signed in once and the app linked.
  const keychain = await createTestKeychain();
  const first = launchApp(keychain);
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
    expect(changes.filter((change) => change.id === request.id).map(({ type, status }) => [type, status])).toEqual([['added', 'queued']]);
  } finally {
    await first.app.stop();
    await restarted?.app.stop();
    await deleteTestKeychain(keychain);
  }
});

test('the app refreshes its bridge session on its own before each access token expires and stays linked @TS006 @happyPath', async () => {
  // Given: the bridge on the emulator suite and the app linked as the owner.
  const keychain = await createTestKeychain();
  const launched = launchApp(keychain);
  const { app, browser } = launched;

  try {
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
  } finally {
    await app.stop();
    await deleteTestKeychain(keychain);
  }
}, TWO_REFRESHES_TIMEOUT_MS);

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

function expiresAtMs({ access_token }: TokenPair): number {
  return Number(jwtPayload(access_token)['exp']) * 1_000;
}

test('a corrupt Keychain item makes the start fail without putting any of its token in the error or the log @TS005', async () => {
  // Given: the app's Keychain item holds unreadable JSON around a refresh-token-like value.
  const keychain = await createTestKeychain();
  const launched = launchApp(keychain);
  await new Keychain({ account: bridgeTarget('emulator').baseUrl.host, path: keychain.path }).write(`{"tokens":{"refresh_token":${CORRUPT_ITEM_TOKEN}}}`);

  try {
    // When the app starts; then it fails with a fixed message that quotes nothing of the item.
    const failure = await launched.app.start().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(tokenFragmentsIn([(failure as Error).message, ...launched.logs], CORRUPT_ITEM_TOKEN)).toEqual([]);
    expect(launched.browser.opened).toEqual([]);
  } finally {
    await launched.app.stop();
    await deleteTestKeychain(keychain);
  }
});

/** The lines holding any run of TOKEN_FRAGMENT_LENGTH characters from `token`. */
function tokenFragmentsIn(lines: string[], token: string): string[] {
  const fragments = Array.from({ length: token.length - TOKEN_FRAGMENT_LENGTH + 1 }, (_, start) => token.slice(start, start + TOKEN_FRAGMENT_LENGTH));
  return lines.filter((line) => fragments.some((fragment) => line.includes(fragment)));
}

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
