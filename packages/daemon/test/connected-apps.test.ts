// F004 TSM001: the linked app's menu lists the owner's connected apps. "Claude" connects by its published identity
// (served by the Hosting emulator) and "Claude Code" registers itself, both through the F002 sign-in; the test then
// writes their connected and last-used times as an administrator. The app links as the owner, and the list it gets
// from the bridge is read from the app's own bridge fetch.
// TS002 runs one row per elapsed time: only Claude Code is connected, last used that long ago.
// TS003: Claude Code refreshes its sign-in while the app is linked, and the app's next bridge-session refresh (every
// 2.5 s on the emulator's 5 s tokens) refetches the list, the least gap between fetches shortened.
// TS007: registrations left waiting for a sign-in (self-registered, or the app's own unfinished Sign In) are never
// listed, and an app unused for over 30 days is listed again once it refreshes with its (fresh) refresh token.
// TS008: rows sharing a name are tagged with their connected date (and time, on the same day); the revoke runs through
// the alert stand-in as in revoke.test.ts, and the revoked app's unexpired token is captured just before it starts.
// TS009: the bridge's self-registration takes each unusual name as is (control characters, over 40 characters, empty or
// absent), so the app registers under it itself; the revoke answer is held as in revoke.test.ts's TS004.
import { expect, test, vi } from 'vitest';
import {
  callTool,
  clearClientRecords,
  clientRecord,
  clientRecordId,
  EMULATOR_OWNER_UID,
  expectInvalidToken,
  type HttpExchange,
  jwtPayload,
  ownerIdToken,
  postMcp,
  recordingFetch,
  REDIRECT_URI,
  refreshTokens,
  registerClient,
  writeClientRecord,
} from '../../function/test/support.js';
import { bridgeTarget } from '../src/bridge.js';
import {
  alertStandIn,
  APP_NAME,
  appRowsShown,
  appSubmenu,
  chooseFromMenu,
  CLAUDE_ID,
  linkOwner,
  LIST_WAIT_MS,
  menuIconShown,
  menuLinesShown,
  menuShown,
  REFRESH_WAIT_MS,
  SHORT_FETCH_GAP_MS,
  shortDate,
  signIn,
  storedTokens,
  switchableBridge,
  THIS_MAC_ROW,
  tokenRequestCount,
  type TokenPair,
  waitForAppRows,
  withLaunchedApp,
} from './support.js';

const MINUTE_MS = 60 * 1_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// The return address both test clients register (function test support).
const RETURN_ADDRESS = new URL(REDIRECT_URI).host;
// The fields each listed app carries, and nothing else.
const LISTED_FIELDS = ['connectedAt', 'id', 'isThisCaller', 'lastUsedAt', 'name'];
const CONNECTED_APPS_PATH = '/connected-apps';
const REVOKE_PATH = `${CONNECTED_APPS_PATH}/revoke`;
// The menu drops a revoked row, and shows the list fetched again after it, within this long of the bridge's answer.
const AFTER_REVOKE_WAIT_MS = 2_000;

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
            [THIS_MAC_ROW, true],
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
          [APP_NAME, true],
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
      await waitForAppRows(app, ['Claude — used 5 hours ago', 'Claude Code — used 3 days ago', THIS_MAC_ROW], LIST_WAIT_MS);
      const opensBefore = browser.opened.length;

      // When Claude Code refreshes its sign-in with its refresh token.
      await refreshTokens(claudeCodeId, claudeCodeTokens.refresh_token);
      // And the app's next bridge-session refresh completes, and the owner opens the menu-bar menu; then the menu
      // lists Claude Code first, used in the last hour, then Claude, then this Mac.
      await waitForAppRows(
        app,
        ['Claude Code — used in the last hour', 'Claude — used 5 hours ago', THIS_MAC_ROW],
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
      await waitForAppRows(app, [THIS_MAC_ROW], LIST_WAIT_MS);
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

test('registrations waiting for a sign-in and apps unused for over 30 days are left out of the list until used again @TS007 @edgePath', async () => {
  // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const now = Date.now();
  // And Claude Code connected 40 days ago and was last used 29 days ago (a few hours past, so the row rounds down to 29).
  const claudeCode = { connectedAt: now - 40 * DAY_MS, lastUsedAt: now - 29 * DAY_MS - 4 * HOUR_MS };
  const claudeCodeId = await registerClient('Claude Code');
  await signIn(claudeCodeId, idToken);
  await setTimes(claudeCodeId, claudeCode, { registeredAt: claudeCode.connectedAt });
  // And "Old Tool" registered itself, connected 60 days ago and was last used 31 days ago; its refresh token is fresh.
  const oldTool = { connectedAt: now - 60 * DAY_MS, lastUsedAt: now - 31 * DAY_MS };
  const oldToolId = await registerClient('Old Tool');
  const oldToolTokens = await signIn(oldToolId, idToken);
  await setTimes(oldToolId, oldTool, { registeredAt: oldTool.connectedAt });
  // And "Half Tool" registered itself, but the owner never finished its sign-in.
  const halfToolId = await registerClient('Half Tool');
  // And an earlier "Sign In…" from the app was never finished, leaving a registration under the app's name.
  const unfinishedId = await registerClient(APP_NAME);
  const neverListed = [halfToolId, unfinishedId];

  const recorder = recordingFetch();
  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      // When the owner opens the menu-bar menu; then the section lists exactly Claude Code, then this Mac.
      await waitForAppRows(app, ['Claude Code — used 29 days ago', THIS_MAC_ROW], LIST_WAIT_MS);
      // And the list the bridge gave the app names neither Old Tool, Half Tool nor the unfinished registration.
      const listedIds = listGiven(recorder.exchanges).apps.map(({ id }) => id);
      expect(listedIds).toHaveLength(2);
      for (const hidden of [oldToolId, ...neverListed]) expect(listedIds).not.toContain(clientRecordId(hidden));

      // When Old Tool refreshes its sign-in with its refresh token, and the app's next bridge-session refresh
      // completes, and the owner opens the menu-bar menu; then Old Tool is listed first, used in the last hour.
      await refreshTokens(oldToolId, oldToolTokens.refresh_token);
      await waitForAppRows(
        app,
        ['Old Tool — used in the last hour', 'Claude Code — used 29 days ago', THIS_MAC_ROW],
        REFRESH_WAIT_MS,
      );
      // And Old Tool's submenu reads "Connected <the date Old Tool was connected>", a separator, then "Revoke…".
      expect(appRowsShown(app)[0]?.submenu).toEqual(appSubmenu(oldTool.connectedAt, Date.now()));
      // And Half Tool and the unfinished registration are still not listed.
      const relisted = listGiven(recorder.exchanges).apps.map(({ id }) => id);
      for (const hidden of neverListed) expect(relisted).not.toContain(clientRecordId(hidden));
    },
    { fetch: recorder.fetch, connectedAppsGapMs: SHORT_FETCH_GAP_MS },
  );
});

test('apps sharing a name are told apart by their connected date, and revoking one leaves the other working @TS008 @edgePath', async () => {
  // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const now = Date.now();
  // And two registrations of Claude Code are connected: the first connected 27 days ago and last used 30 hours ago,
  // the second connected 10 days ago and last used 4 days ago.
  const firstClaudeCode = await connectRegistered('Claude Code', { connectedAt: now - 27 * DAY_MS, lastUsedAt: now - 30 * HOUR_MS }, idToken);
  const secondClaudeCode = await connectRegistered('Claude Code', { connectedAt: now - 10 * DAY_MS, lastUsedAt: now - 4 * DAY_MS }, idToken);
  // And two registrations of Cursor are connected 12 days ago (one UTC day), at 9:15 AM and at 2:30 PM, and both were
  // last used exactly when the first Claude Code was.
  const twelveDaysAgo = new Date(now - 12 * DAY_MS);
  const cursorDay = Date.UTC(twelveDaysAgo.getUTCFullYear(), twelveDaysAgo.getUTCMonth(), twelveDaysAgo.getUTCDate());
  const lastUsedAt = firstClaudeCode.times.lastUsedAt;
  await connectRegistered('Cursor', { connectedAt: cursorDay + 9 * HOUR_MS + 15 * MINUTE_MS, lastUsedAt }, idToken);
  await connectRegistered('Cursor', { connectedAt: cursorDay + 14 * HOUR_MS + 30 * MINUTE_MS, lastUsedAt }, idToken);
  // And an earlier registration of the app, from a link whose Keychain item was lost, connected 20 days ago and was
  // last used 6 days ago.
  const earlierApp = await connectRegistered(APP_NAME, { connectedAt: now - 20 * DAY_MS, lastUsedAt: now - 6 * DAY_MS }, idToken);

  const connected = (at: number) => shortDate(at, now);
  const firstClaudeCodeRow = `Claude Code (connected ${connected(firstClaudeCode.times.connectedAt)}) — used yesterday`;
  const othersUntouched = [
    `Cursor (connected ${connected(cursorDay)}, 2:30 PM) — used yesterday`,
    `Cursor (connected ${connected(cursorDay)}, 9:15 AM) — used yesterday`,
  ];
  const earlierAppRow = `${APP_NAME} (connected ${connected(earlierApp.times.connectedAt)}) — used 6 days ago`;
  const recorder = recordingFetch();
  const alerts = alertStandIn();
  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      // When the owner opens the menu-bar menu; then the Connected Apps section lists, in order:
      await waitForAppRows(
        app,
        [
          firstClaudeCodeRow,
          ...othersUntouched,
          `Claude Code (connected ${connected(secondClaudeCode.times.connectedAt)}) — used 4 days ago`,
          earlierAppRow,
          THIS_MAC_ROW,
        ],
        LIST_WAIT_MS,
      );
      const listsBefore = listCalls(recorder.exchanges).length;
      // (The first Claude Code has just refreshed, so it holds an access token that has not expired.)
      const firstHeld = await refreshTokens(firstClaudeCode.id, firstClaudeCode.tokens.refresh_token);

      // When the owner chooses "Revoke…" in the first Claude Code's submenu.
      const revoking = chooseFromMenu(app, firstClaudeCodeRow, 'Revoke…');
      // Then a confirmation alert shows the message "Revoke “Claude Code”?".
      await vi.waitFor(() => expect(alerts.shown.map(({ message }) => message)).toEqual(['Revoke “Claude Code”?']));
      // When the owner chooses "Revoke", and the bridge confirms the revoke.
      alerts.choose('Revoke');
      await revoking;
      // Then (checked straight after the confirm, inside its lifetime) the first Claude Code's next tool call, made with
      // its unexpired access token, is told to sign in.
      expectInvalidToken(await postMcp(`Bearer ${firstHeld.access_token}`));
      expect(Number(jwtPayload(firstHeld.access_token)['exp']) * 1_000).toBeGreaterThan(Date.now());

      // And once the app has the list the bridge gives after the revoke, the menu lists "Claude Code — used 4 days ago"
      // for the second Claude Code, with no connected date in its row, and every other row reads as before.
      await vi.waitFor(() => {
        const lists = listCalls(recorder.exchanges);
        expect(lists.length).toBeGreaterThan(listsBefore);
        expect(lists.at(-1)?.response?.status).toBe(200);
      }, { timeout: AFTER_REVOKE_WAIT_MS });
      expect(listGiven(recorder.exchanges).apps.map(({ id }) => id)).not.toContain(clientRecordId(firstClaudeCode.id));
      await waitForAppRows(app, [...othersUntouched, 'Claude Code — used 4 days ago', earlierAppRow, THIS_MAC_ROW], AFTER_REVOKE_WAIT_MS);
      // And the second Claude Code's next tool call confirms the caller is the owner (its seeded access token has
      // outlived the emulator's 5 s lifetime, so it calls with the one its refresh gives now, after the menu was read),
      // and its next refresh gives it working tokens.
      const owner = { uid: EMULATOR_OWNER_UID, clientId: secondClaudeCode.id };
      const secondNow = await refreshTokens(secondClaudeCode.id, secondClaudeCode.tokens.refresh_token);
      expect(await callTool(secondNow.access_token, 'whoami')).toMatchObject(owner);
      const secondNext = await refreshTokens(secondClaudeCode.id, secondNow.refresh_token);
      expect(await callTool(secondNext.access_token, 'whoami')).toMatchObject(owner);
    },
    { fetch: recorder.fetch, confirm: alerts.confirm },
  );
});

// The @TS009 Examples: the name an app registered under, and how its row and revoke alert show it.
const UNUSUAL_NAMES = [
  { registered: '"Claude Code" followed by a newline and a bell character', name: 'Claude Code\n\u0007', display: 'Claude Code' },
  {
    registered: '"Research Assistant for the Quarterly Review" (43 characters)',
    name: 'Research Assistant for the Quarterly Review',
    display: 'Research Assistant for the Quarterly Re…',
  },
  { registered: 'an empty name', name: '', display: 'Unnamed app' },
  { registered: 'no name at all', name: null, display: 'Unnamed app' },
];

test.each(UNUSUAL_NAMES)('an app registered under $registered shows as "$display" in its row and its alerts @TS009 @edgePath', async ({ name, display }) => {
  // Given the bridge is running on the emulator suite behind its public address.
  await clearClientRecords();
  const now = Date.now();
  // And an app registered under the name <registered> (the bridge's self-registration keeps it as given) is connected
  // and was last used 20 minutes ago.
  const { id } = await connectRegistered(name, { connectedAt: now - 10 * DAY_MS, lastUsedAt: now - 20 * MINUTE_MS }, await ownerIdToken());
  expect((await clientRecord(id))?.['clientName']).toEqual(name === null ? { nullValue: null } : { stringValue: name });
  const row = `${display} — used in the last hour`;
  const bridge = await switchableBridge();
  const alerts = alertStandIn();
  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      // When the owner opens the menu-bar menu; then the Connected Apps section lists "<display> — used in the last
      // hour", then this Mac.
      await waitForAppRows(app, [row, THIS_MAC_ROW], LIST_WAIT_MS);
      const held = bridge.holdAnswers(REVOKE_PATH);

      // When the owner chooses "Revoke…" in that app's submenu; then a confirmation alert shows the message
      // "Revoke “<display>”?" and its detail.
      const revoking = chooseFromMenu(app, row, 'Revoke…');
      await vi.waitFor(() =>
        expect(alerts.shown.map(({ message, detail }) => ({ message, detail }))).toEqual([
          {
            message: `Revoke “${display}”?`,
            detail: `${display} is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again.`,
          },
        ]),
      );

      // When the owner chooses "Revoke" while the revoke is in flight; then that app's row reads "<display> —
      // revoking…", cannot be chosen and opens no submenu.
      alerts.choose('Revoke');
      await held.answered;
      await vi.waitFor(() => expect(appRowsShown(app)).toContainEqual({ line: `${display} — revoking…`, canBeChosen: false }));

      // When the bridge confirms the revoke; then the menu no longer lists that app.
      held.release();
      await revoking;
      await waitForAppRows(app, [THIS_MAC_ROW], AFTER_REVOKE_WAIT_MS);
    },
    { fetch: bridge.fetch, confirm: alerts.confirm },
  );
});

/** A self-registered app (under no name at all when `name` is null) the owner signed in through F002, then back-dated as an administrator. */
async function connectRegistered(name: string | null, times: Times, idToken: string): Promise<{ id: string; tokens: TokenPair; times: Times }> {
  const id = await registerClient(name);
  const tokens = await signIn(id, idToken);
  await setTimes(id, times, { registeredAt: times.connectedAt });
  return { id, tokens, times };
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

/** The app's list fetches, in order. */
function listCalls(exchanges: HttpExchange[]): HttpExchange[] {
  return exchanges.filter(({ url }) => url.pathname === CONNECTED_APPS_PATH);
}

/** The body of the last list the bridge gave the app through its fetch. */
function listGiven(exchanges: HttpExchange[]): { apps: ({ id: string; name: string | null; isThisCaller: boolean } & Times)[] } {
  const listed = listCalls(exchanges).at(-1);
  expect(listed?.response?.status).toBe(200);
  return listed?.response?.body as ReturnType<typeof listGiven>;
}
