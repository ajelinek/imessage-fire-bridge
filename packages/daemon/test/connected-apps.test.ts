// F004 TSM001: the linked app's menu lists the owner's connected apps. "Claude" connects by its published identity
// (served by the Hosting emulator) and "Claude Code" registers itself, both through the F002 sign-in; the test then
// writes their connected and last-used times as an administrator. The app links as the owner, and the list it gets
// from the bridge is read from the app's own bridge fetch.
// TS002 runs one row per elapsed time: only Claude Code is connected, last used that long ago.
// TS003: Claude Code refreshes its sign-in while the app is linked, and the app's next bridge-session refresh (every
// 2.5 s on the emulator's 5 s tokens) refetches the list, the least gap between fetches shortened.
import { expect, test, vi } from 'vitest';
import {
  authorizeWith,
  clearClientRecords,
  emulatorFixture,
  exchangeForTokens,
  type HttpExchange,
  ownerIdToken,
  recordingFetch,
  refreshTokens,
  registerClient,
  writeClientRecord,
} from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import {
  linkOwner,
  MENU_DATES,
  menuIconShown,
  menuLinesShown,
  menuShown,
  REFRESH_WAIT_MS,
  storedTokens,
  switchableBridge,
  tokenRequestCount,
  type MenuLine,
  withLaunchedApp,
} from './support.js';

const MINUTE_MS = 60 * 1_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// Served by the Hosting emulator from hosting/emulator-test/claude-client.json, with the client name "Claude".
const CLAUDE_ID = emulatorFixture('claude-client.json');
// The return address both test clients register (function test support).
const RETURN_ADDRESS = '127.0.0.1:7777';
// The fields each listed app carries, and nothing else.
const LISTED_FIELDS = ['connectedAt', 'id', 'isThisCaller', 'lastUsedAt', 'name'];
// The first fetch of the list lands within this long of the link opening.
const LIST_WAIT_MS = 5_000;
// The least gap between the starts of two list fetches in TS003: under the emulator's 2.5 s refresh period, so each
// bridge-session refresh refetches the list.
const SHORT_FETCH_GAP_MS = 1_000;
const CONNECTED_APPS_PATH = '/connected-apps';

type Times = { connectedAt: number; lastUsedAt: number };

test('while the Mac is linked, its menu lists every connected app with its last use, and this Mac last @TS001 @happyPath', async () => {
  // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const now = Date.now();
  // And Claude connected 27 days ago and was last used 20 minutes ago.
  const claude = { connectedAt: now - 27 * DAY_MS, lastUsedAt: now - 20 * MINUTE_MS };
  await signIn(CLAUDE_ID, idToken);
  await setTimes(CLAUDE_ID, claude);
  // And Claude Code connected 10 days ago and was last used 30 hours ago.
  const claudeCode = { connectedAt: now - 10 * DAY_MS, lastUsedAt: now - 30 * HOUR_MS };
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeTokens = await signIn(claudeCodeId, idToken);
  await setTimes(claudeCodeId, claudeCode, { registeredAt: claudeCode.connectedAt });

  const recorder = recordingFetch();
  await withLaunchedApp(
    async (launched, keychain) => {
      const { app } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);

      // When the owner opens the menu-bar menu; then the menu reads, in order:
      const host = bridgeTarget('emulator').baseUrl.host;
      await vi.waitFor(
        () =>
          expect(menuLinesShown(app).map(({ line, canBeChosen }) => [line, canBeChosen])).toEqual([
            ['Linked', false],
            [`Bridge: ${host}`, false],
            ['(separator)', undefined],
            ['Connected Apps', false],
            ['Claude — used in the last hour', true],
            ['Claude Code — used yesterday', true],
            ['iMessage Fire Bridge for Mac — this Mac', true],
            ['(separator)', undefined],
            ['Quit iMessage Fire Bridge', true],
          ]),
        { timeout: LIST_WAIT_MS, interval: 50 },
      );
      const lines = menuLinesShown(app);
      // And "Quit iMessage Fire Bridge" has the shortcut ⌘Q.
      expect(lines.at(-1)).toMatchObject({ line: 'Quit iMessage Fire Bridge', shortcut: 'Command+Q' });
      // And Claude's, Claude Code's and this Mac's rows each open a submenu: "Connected <date>", which cannot be
      // chosen, then a separator, then "Revoke…".
      expect(lines[4]?.submenu).toEqual(appSubmenu(claude.connectedAt, now));
      expect(lines[5]?.submenu).toEqual(appSubmenu(claudeCode.connectedAt, now));
      expect(lines[6]?.submenu).toEqual(appSubmenu(Date.now(), Date.now()));
      // And the menu-bar tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope.
      expect(menuShown(app).tooltip).toBe('iMessage Fire Bridge: Linked');
      expect(menuIconShown(app)).toBe('solid');

      // And the list the bridge gave the app names, for each app, only its id, name, last-used time, connected
      // date and whether it is this Mac.
      const body = listGiven(recorder.exchanges);
      expect(body.apps).toHaveLength(3);
      for (const listed of body.apps) {
        expect(Object.keys(listed).sort()).toEqual(LISTED_FIELDS);
        expect(listed.id).toMatch(/^[0-9a-f]{64}$/);
      }
      expect(body.apps.map(({ name, isThisCaller }) => [name, isThisCaller])).toEqual(
        expect.arrayContaining([
          ['Claude', false],
          ['Claude Code', false],
          ['iMessage Fire Bridge for Mac', true],
        ]),
      );
      expect(body.apps.find(({ name }) => name === 'Claude')).toMatchObject(claude);
      expect(body.apps.find(({ name }) => name === 'Claude Code')).toMatchObject(claudeCode);
      // And that list contains no client secret, token, return address or identity-document URL.
      const text = JSON.stringify(body);
      const appTokens = await storedTokens(keychain);
      for (const secret of [claudeCodeTokens.access_token, claudeCodeTokens.refresh_token, appTokens.access_token, appTokens.refresh_token]) {
        expect(text).not.toContain(secret);
      }
      expect(text).not.toMatch(/secret|token|redirect|http/i);
      expect(text).not.toContain(RETURN_ADDRESS);
      expect(text).not.toContain(CLAUDE_ID);
    },
    { fetch: recorder.fetch },
  );
});

// The @TS002 Examples: how long ago Claude Code was last used, and the text its row reads (rounded down).
const LAST_USED_ROWS = [
  { elapsed: '20 minutes', elapsedMs: 20 * MINUTE_MS, text: 'used in the last hour' },
  { elapsed: '1 hour 30 minutes', elapsedMs: HOUR_MS + 30 * MINUTE_MS, text: 'used 1 hour ago' },
  { elapsed: '5 hours 10 minutes', elapsedMs: 5 * HOUR_MS + 10 * MINUTE_MS, text: 'used 5 hours ago' },
  { elapsed: '30 hours', elapsedMs: 30 * HOUR_MS, text: 'used yesterday' },
  { elapsed: '3 days 4 hours', elapsedMs: 3 * DAY_MS + 4 * HOUR_MS, text: 'used 3 days ago' },
];

test.each(LAST_USED_ROWS)('an app last used $elapsed ago reads "$text" in the menu @TS002 @happyPath', async ({ elapsedMs, text }) => {
  // Given the bridge is running on the emulator suite behind its public address.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  // And Claude Code was last used <elapsed> ago.
  const now = Date.now();
  const claudeCodeId = await registerClient('Claude Code');
  await signIn(claudeCodeId, idToken);
  await setTimes(claudeCodeId, { connectedAt: now - 10 * DAY_MS, lastUsedAt: now - elapsedMs });

  await withLaunchedApp(async (launched) => {
    // And the app is linked as the owner.
    await linkOwner(launched);
    // When the owner opens the menu-bar menu; then Claude Code's row reads "Claude Code — <text>".
    await vi.waitFor(
      () => expect(menuLinesShown(launched.app).map(({ line }) => line)).toContain(`Claude Code — ${text}`),
      { timeout: LIST_WAIT_MS, interval: 50 },
    );
  });
});

test("an app that refreshes its sign-in moves to the top of the list after the app's next session refresh @TS003 @happyPath", async () => {
  // Given the bridge is running on the emulator suite behind its public address.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const now = Date.now();
  // And Claude was last used 5 hours ago.
  await signIn(CLAUDE_ID, idToken);
  await setTimes(CLAUDE_ID, { connectedAt: now - 27 * DAY_MS, lastUsedAt: now - 5 * HOUR_MS });
  // And Claude Code connected 10 days ago and was last used 3 days ago.
  const claudeCode = { connectedAt: now - 10 * DAY_MS, lastUsedAt: now - 3 * DAY_MS };
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeTokens = await signIn(claudeCodeId, idToken);
  await setTimes(claudeCodeId, claudeCode, { registeredAt: claudeCode.connectedAt });

  await withLaunchedApp(
    async (launched) => {
      const { app, browser } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      // And the menu lists "Claude — used 5 hours ago", then "Claude Code — used 3 days ago", then this Mac.
      await waitForAppRows(app, ['Claude — used 5 hours ago', 'Claude Code — used 3 days ago', 'iMessage Fire Bridge for Mac — this Mac'], LIST_WAIT_MS);
      const opensBefore = browser.opened.length;

      // When Claude Code refreshes its sign-in with its refresh token.
      await refreshTokens(claudeCodeId, claudeCodeTokens.refresh_token);
      // And the app's next bridge-session refresh completes, and the owner opens the menu-bar menu; then the menu
      // lists Claude Code first, used in the last hour, then Claude, then this Mac.
      await waitForAppRows(
        app,
        ['Claude Code — used in the last hour', 'Claude — used 5 hours ago', 'iMessage Fire Bridge for Mac — this Mac'],
        REFRESH_WAIT_MS,
      );
      // And Claude Code's submenu still reads "Connected <the date Claude Code was connected>".
      expect(appRowsShown(app)[0]?.submenu).toEqual(appSubmenu(claudeCode.connectedAt, Date.now()));
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensBefore);
    },
    { connectedAppsGapMs: SHORT_FETCH_GAP_MS },
  );
});

test('within a minute of the last list fetch, menu opens and bridge-session refreshes fetch nothing @TS003', async () => {
  // Given the bridge is running on the emulator suite, and the app is linked as the owner with its list shown.
  await clearClientRecords();
  const bridge = await switchableBridge();
  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      await linkOwner(launched);
      await waitForAppRows(app, ['iMessage Fire Bridge for Mac — this Mac'], LIST_WAIT_MS);
      // When the owner opens the menu twice, and two bridge-session refreshes complete: the app sends the third token
      // request only once the second refresh has run through to refetching the list, as refreshConnectedApps allows.
      app.refreshConnectedApps();
      app.refreshConnectedApps();
      const refreshesBefore = tokenRequestCount(bridge);
      await vi.waitFor(() => expect(tokenRequestCount(bridge)).toBeGreaterThanOrEqual(refreshesBefore + 3), {
        timeout: REFRESH_WAIT_MS,
        interval: 50,
      });
      // Then the app has fetched the list only once, on becoming Linked.
      expect(bridge.calledPaths.filter((path) => path === CONNECTED_APPS_PATH)).toHaveLength(1);
    },
    { fetch: bridge.fetch },
  );
});

/** The Connected Apps section's rows the menu shows: between its header and the next separator. */
function appRowsShown(app: BridgeApp): MenuLine[] {
  const lines = menuLinesShown(app);
  const rows = lines.slice(lines.findIndex(({ line }) => line === 'Connected Apps') + 1);
  return rows.slice(0, rows.findIndex(({ line }) => line === '(separator)'));
}

/** Resolves once the Connected Apps section's rows read `rows`, in order, failing after `timeoutMs`. */
function waitForAppRows(app: BridgeApp, rows: string[], timeoutMs: number): Promise<void> {
  return vi.waitFor(() => expect(appRowsShown(app).map(({ line }) => line)).toEqual(rows), { timeout: timeoutMs, interval: 50 });
}

/** The F002 sign-in for this client: the owner approves on the consent page and the client exchanges its code. */
async function signIn(clientId: string, idToken: string): Promise<{ access_token: string; refresh_token: string }> {
  return exchangeForTokens(clientId, await authorizeWith(clientId, idToken));
}

/** Writes when this app connected and was last used to its bridge record, as an administrator; a registration also gets its creation time. */
function setTimes(clientId: string, { connectedAt, lastUsedAt }: Times, { registeredAt }: { registeredAt?: number } = {}): Promise<void> {
  return writeClientRecord(clientId, {
    lastSeenAt: timestamp(connectedAt),
    lastUsedAt: timestamp(lastUsedAt),
    ...(registeredAt === undefined ? {} : { createdAt: timestamp(registeredAt) }),
  });
}

function timestamp(epochMs: number): { timestampValue: string } {
  return { timestampValue: new Date(epochMs).toISOString() };
}

/** An app row's submenu: "Connected <date>" (short month and day, with the year when it isn't this year), a separator, "Revoke…". */
function appSubmenu(connectedAt: number, now: number): MenuLine[] {
  return [{ line: `Connected ${shortDate(connectedAt, now)}`, canBeChosen: false }, { line: '(separator)' }, { line: 'Revoke…', canBeChosen: true }];
}

function shortDate(epochMs: number, now: number): string {
  const year = (ms: number) => new Date(ms).getUTCFullYear();
  const withYear = year(epochMs) === year(now) ? {} : { year: 'numeric' as const };
  return new Intl.DateTimeFormat(MENU_DATES.locale, { timeZone: MENU_DATES.timeZone, month: 'short', day: 'numeric', ...withYear }).format(epochMs);
}

/** The body of the last list the bridge gave the app through its fetch. */
function listGiven(exchanges: HttpExchange[]): { apps: ({ id: string; name: string | null; isThisCaller: boolean } & Times)[] } {
  const listed = exchanges.filter(({ url }) => url.pathname === CONNECTED_APPS_PATH).at(-1);
  expect(listed?.response?.status).toBe(200);
  return listed?.response?.body as ReturnType<typeof listGiven>;
}
