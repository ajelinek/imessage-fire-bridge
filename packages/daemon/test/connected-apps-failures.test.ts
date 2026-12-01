// F004 TSM004: when listing or revoking the connected apps fails. A failing list applies only to the app's list calls,
// through the bridge stand-in (switchableBridge) in front of the Hosting emulator; every other bridge call, including
// the app's session refresh and its Firebase sign-in exchange, keeps reaching the bridge. "The owner opens the menu"
// is the tray's menu-will-show (refreshConnectedApps), after the shortened least gap between list fetches has passed.
// TS013: "Claude" connects by its published identity (served by the Hosting emulator) through the F002 sign-in, and
// the test writes its connected and last-used times as an administrator.
// TS014: a failing revoke applies only to the app's revoke calls, the same way; "the Mac has no network" and "the
// network returns" are F003's stand-in (no bridge call answers and isOnline() is false). The alerts are the
// confirmation alert's stand-in, and "the app tried the revoke once" and "asked for the list again" are read from the
// stand-in's record of the app's bridge calls. While offline the app may leave Linked (F003), so the menu is checked
// once the network has returned.
// TS015: "the bridge's next answer to the app's <call> is a sign-in failure for an expired access token" is the stand-in's
// answerOnceAsExpiredSession; the status each of the app's calls to that path was answered with is recorded.
// When the renewal after a refused revoke is refused too, "the bridge ends this Mac's sign-in" is deleting its client
// record while its revoke call is held on the way.
// TS016: Claude's registration is changed after the menu listed it (deleted by the test, or revoked by the app's own
// revoke call made straight to the bridge), and the default least gap keeps the menu from refetching until the revoke.
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { API_VERSION } from '../../function/src/api-contract.js';
import {
  callTool,
  clearClientRecords,
  clientRecord,
  clientRecordId,
  clientRecords,
  deleteClientRecord,
  EMULATOR_OWNER_UID,
  expectInvalidToken,
  jwtPayload,
  ownerIdToken,
  postMcp,
  refreshTokens,
  registerClient,
} from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { revokeConnectedApp, type ConnectedAppsView } from '../src/connected-apps.js';
import {
  alertStandIn,
  type AlertStandIn,
  appRowsShown,
  chooseFromMenu,
  CLAUDE_ID,
  CONNECTED_APPS_PATH,
  expectSendRequestWithinBudget,
  linkOwner,
  LIST_WAIT_MS,
  menuIconShown,
  menuShown,
  OUTAGE_RETRY_MS,
  registeredClientId,
  REVOKE_PATH,
  SERVER_ERROR_STATUS,
  setTimes,
  SHORT_FETCH_GAP_MS,
  signIn,
  storedTokens,
  switchableBridge,
  type SwitchableBridge,
  THIS_MAC_ROW,
  TOKEN_ENDPOINT_PATH,
  type TokenPair,
  waitForAppRows,
  waitForLinkedMenu,
  waitForMenuLines,
  withLaunchedApp,
} from './support.js';

const MINUTE_MS = 60 * 1_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const CLAUDE_ROW = 'Claude — used in the last hour';
const CLAUDE_CODE_ROW = 'Claude Code — used in the last hour';
const REFRESH_FAILED_LINE = 'Couldn’t refresh connected apps';
const BRIDGE_ENDED_DETAIL = 'The bridge ended this sign-in.';
// The bridge on the emulator suite runs API_VERSION, as the app does; the stand-in answers as the next one.
const MOVED_BRIDGE_VERSION = API_VERSION + 1;

/** One row of @TS013's Examples: why the list calls fail, and whether the app's log must name both API versions. */
type ListFailure = { cause: string; failListCalls: (bridge: SwitchableBridge) => void; logsBothVersions: boolean };

// Each recovery ("the bridge answers the list calls again", "the bridge is back on the app's API version") is answerAgain().
const LIST_FAILURES: ListFailure[] = [
  { cause: 'the bridge stops answering them', failListCalls: (bridge) => bridge.stopAnswering(CONNECTED_APPS_PATH), logsBothVersions: false },
  {
    cause: 'the bridge answers them with a server error',
    failListCalls: (bridge) => bridge.failWith(SERVER_ERROR_STATUS, CONNECTED_APPS_PATH),
    logsBothVersions: false,
  },
  {
    cause: "the bridge has moved to an API version one above the app's",
    failListCalls: (bridge) => bridge.answerAsApiVersion(MOVED_BRIDGE_VERSION, CONNECTED_APPS_PATH),
    logsBothVersions: true,
  },
];

test.each(LIST_FAILURES)(
  'when the list fails because $cause, the menu says so, keeps the link and any rows it had, and recovers on the next fetch @TS013 @errorPath',
  async ({ failListCalls, logsBothVersions }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    await clearClientRecords();
    const idToken = await ownerIdToken();
    // And Claude is connected and was last used 20 minutes ago.
    const now = Date.now();
    await signIn(CLAUDE_ID, idToken);
    await setTimes(CLAUDE_ID, { connectedAt: now - 27 * DAY_MS, lastUsedAt: now - 20 * MINUTE_MS });
    // And the bridge's list calls fail because <cause>.
    const bridge = await switchableBridge();
    failListCalls(bridge);

    await withLaunchedApp(
      async (launched) => {
        const { app, browser, logs } = launched;
        // When the app is linked as the owner.
        await linkOwner(launched);
        const opensBefore = browser.opened.length;

        // And the owner opens the menu-bar menu; then the menu reads, in order: Linked, Bridge: <the emulator's Hosting host>,
        // a separator, Connected Apps, "Couldn’t load connected apps", a separator, Quit (only Quit can be chosen).
        await openMenu(app);
        await waitForLinkedMenu(app, [['Couldn’t load connected apps', false]], LIST_WAIT_MS);
        // And the menu-bar tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope.
        expectStillLinked(app);
        // And <log check>: on an API mismatch, the app's log names the app's API version and the bridge's.
        if (logsBothVersions) {
          expect(logs).toContainEqual(expect.stringContaining(`app API v${API_VERSION}, bridge API v${MOVED_BRIDGE_VERSION}`));
        }

        // When <recovery>, and the owner opens the menu-bar menu; then the section lists Claude, then this Mac, with no failure line.
        bridge.answerAgain();
        await openMenu(app);
        await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);

        // When the bridge's list calls fail again because <cause>, and the owner opens the menu-bar menu.
        failListCalls(bridge);
        await openMenu(app);
        // Then the section lists Claude, then this Mac, then "Couldn’t refresh connected apps", which cannot be chosen.
        await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW, REFRESH_FAILED_LINE], LIST_WAIT_MS);
        const [claudeRow, , refreshFailed] = appRowsShown(app);
        expect(refreshFailed?.canBeChosen).toBe(false);
        // And Claude's row still opens its submenu ending in "Revoke…".
        expect(claudeRow?.canBeChosen).toBe(true);
        expect(claudeRow?.submenu?.at(-1)).toEqual({ line: 'Revoke…', canBeChosen: true });
        // And the menu still shows "Linked", the tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope.
        expect(menuShown(app).lines[0]).toBe('Linked');
        expectStillLinked(app);

        // When <recovery>, and the owner opens the menu-bar menu; then the section lists Claude, then this Mac, with no failure line.
        bridge.answerAgain();
        await openMenu(app);
        await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
        // And the browser has not been opened.
        expect(browser.opened).toHaveLength(opensBefore);
      },
      { fetch: bridge.fetch, connectedAppsGapMs: SHORT_FETCH_GAP_MS },
    );
  },
);

/** One row of @TS014's Examples: the row revoked, why its revoke fails and how that ends, and the alert that explains it. */
type RevokeFailure = {
  target: string;
  row: string;
  cause: string;
  failRevokeCalls: (bridge: SwitchableBridge) => void;
  recover: (bridge: SwitchableBridge) => void;
  message: string;
  detail: string;
};

const OFFLINE = { failRevokeCalls: (bridge: SwitchableBridge) => bridge.dropNetwork(), recover: (bridge: SwitchableBridge) => bridge.restoreNetwork() };
const answerRevokeCallsAgain = (bridge: SwitchableBridge) => bridge.answerAgain();
const CLAUDE_STILL_CONNECTED = 'The bridge didn’t answer, so Claude is still connected. Try again in a moment.';
const REVOKE_FAILURES: RevokeFailure[] = [
  {
    target: 'Claude',
    row: CLAUDE_ROW,
    cause: 'the Mac has no network',
    ...OFFLINE,
    message: 'Couldn’t revoke “Claude”',
    detail: 'This Mac is offline, so Claude is still connected. Try again when the network is back.',
  },
  {
    target: 'this Mac',
    row: THIS_MAC_ROW,
    cause: 'the Mac has no network',
    ...OFFLINE,
    message: 'Couldn’t revoke this Mac',
    detail: 'This Mac is offline, so this Mac is still linked. Try again when the network is back.',
  },
  {
    target: 'Claude',
    row: CLAUDE_ROW,
    cause: 'the bridge stops answering revoke calls',
    failRevokeCalls: (bridge) => bridge.stopAnswering(REVOKE_PATH),
    recover: answerRevokeCallsAgain,
    message: 'Couldn’t revoke “Claude”',
    detail: CLAUDE_STILL_CONNECTED,
  },
  {
    target: 'this Mac',
    row: THIS_MAC_ROW,
    cause: 'the bridge answers revoke calls with a server error',
    failRevokeCalls: (bridge) => bridge.failWith(SERVER_ERROR_STATUS, REVOKE_PATH),
    recover: answerRevokeCallsAgain,
    message: 'Couldn’t revoke this Mac',
    detail: 'The bridge didn’t answer, so this Mac is still linked. Try again in a moment.',
  },
  {
    target: 'Claude',
    row: CLAUDE_ROW,
    cause: "the bridge has moved to an API version one above the app's",
    failRevokeCalls: (bridge) => bridge.answerAsApiVersion(MOVED_BRIDGE_VERSION, REVOKE_PATH),
    recover: answerRevokeCallsAgain,
    message: 'Couldn’t revoke “Claude”',
    detail: CLAUDE_STILL_CONNECTED,
  },
];

test.each(REVOKE_FAILURES)(
  'a revoke of $target that fails because $cause puts the row back and explains why, and nothing is revoked @TS014 @errorPath',
  async ({ row, failRevokeCalls, recover, message, detail }) => {
    // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
    await clearClientRecords();
    const idToken = await ownerIdToken();
    // And Claude is connected.
    const claudeFirst = await signIn(CLAUDE_ID, idToken);
    const bridge = await switchableBridge();
    const alerts = alertStandIn();

    await withLaunchedApp(
      async (launched) => {
        const { app } = launched;
        // And the app is linked as the owner.
        await linkOwner(launched);
        // And the menu lists Claude, then "iMessage Fire Bridge for Mac — this Mac".
        await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);

        // When the owner chooses "Revoke…" in the submenu of "<row>", <cause>, and the owner chooses "Revoke".
        const revoking = chooseFromMenu(app, row, 'Revoke…');
        await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
        failRevokeCalls(bridge);
        alerts.choose('Revoke');
        // Then an alert shows the message "<message>", its detail reads "<detail>" and its only button is "OK".
        await vi.waitFor(() => expect(alerts.shown).toHaveLength(2), { timeout: LIST_WAIT_MS, interval: 50 });
        expect(alerts.shown[1]).toMatchObject({ message, detail, buttons: ['OK'] });
        // And the app tried the revoke once and did not try it again on its own.
        expect(revokeCalls(bridge)).toBe(1);
        // And the app asked the bridge for the list again after the revoke failed.
        expect(bridge.calledPaths.lastIndexOf(CONNECTED_APPS_PATH)).toBeGreaterThan(bridge.calledPaths.indexOf(REVOKE_PATH));

        // When the owner chooses "OK", <recovery>, and the owner opens the menu-bar menu.
        alerts.choose('OK');
        await revoking;
        recover(bridge);
        await openMenu(app);
        // Then the menu shows "Linked" and lists Claude, then "iMessage Fire Bridge for Mac — this Mac", neither of them revoking.
        await waitForMenuLines(app, ['Linked']);
        await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
        // And the row "<row>" can be chosen and opens its submenu ending in "Revoke…".
        const revokedRow = appRowsShown(app).find(({ line }) => line === row);
        expect(revokedRow?.canBeChosen).toBe(true);
        expect(revokedRow?.submenu?.at(-1)).toEqual({ line: 'Revoke…', canBeChosen: true });
        expect(revokeCalls(bridge)).toBe(1);
        // And <still works>.
        if (row === CLAUDE_ROW) await expectClaudeStillWorks(claudeFirst);
        else await expectSendRequestWithinBudget(app);
      },
      { fetch: bridge.fetch, isOnline: bridge.isOnline, retryDelayMs: OUTAGE_RETRY_MS, connectedAppsGapMs: SHORT_FETCH_GAP_MS, confirm: alerts.confirm },
    );
  },
);

test('a revoke that fails while another confirmation is open shows its failure alert after that one closes @TS014 @errorPath', async () => {
  // Given the bridge is running on the emulator suite behind its public address, and Claude is connected.
  await clearClientRecords();
  await signIn(CLAUDE_ID, await ownerIdToken());
  const bridge = await switchableBridge();
  const revokes = heldRevokeCalls(bridge);
  const alerts = alertStandIn();

  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      // And the app is linked as the owner, and the menu lists Claude, then this Mac.
      await linkOwner(launched);
      await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      // And the bridge stops answering revoke calls.
      bridge.stopAnswering(REVOKE_PATH);

      // When the owner revokes Claude, and while that revoke is in flight opens "Revoke…" on this Mac's row.
      const revokingClaude = chooseFromMenu(app, CLAUDE_ROW, 'Revoke…');
      await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
      alerts.choose('Revoke');
      await revokes.reached;
      const revokingThisMac = chooseFromMenu(app, THIS_MAC_ROW, 'Revoke…');
      await vi.waitFor(() => expect(alerts.shown).toHaveLength(2));
      // And Claude's revoke fails (the list is fetched again) while this Mac's confirmation is open.
      revokes.release();
      await vi.waitFor(
        () => {
          const revokedAt = bridge.calledPaths.indexOf(REVOKE_PATH);
          expect(revokedAt).toBeGreaterThanOrEqual(0);
          expect(bridge.calledPaths.lastIndexOf(CONNECTED_APPS_PATH)).toBeGreaterThan(revokedAt);
        },
        { timeout: LIST_WAIT_MS },
      );
      expect(alerts.shown).toHaveLength(2);

      // When the owner chooses "Cancel" on this Mac's confirmation.
      alerts.choose('Cancel');
      // Then the alert for Claude's failed revoke is shown, with its only button "OK".
      await vi.waitFor(() => expect(alerts.shown).toHaveLength(3));
      expect(alerts.shown[2]).toMatchObject({ message: 'Couldn’t revoke “Claude”', detail: CLAUDE_STILL_CONNECTED, buttons: ['OK'] });
      alerts.choose('OK');
      await Promise.all([revokingClaude, revokingThisMac]);
      // And this Mac was not revoked: the app tried only Claude's revoke, and once the bridge answers it still lists both.
      expect(revokeCalls(bridge)).toBe(1);
      bridge.answerAgain();
      await openMenu(app);
      await waitForMenuLines(app, ['Linked']);
      await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
    },
    { fetch: revokes.fetch, connectedAppsGapMs: SHORT_FETCH_GAP_MS, confirm: alerts.confirm },
  );
});

/** One row of @TS015's Examples: the call answered once as an expired session, the owner's action, and its outcome. */
type ExpiredSessionCall = {
  call: string;
  path: string;
  act: (app: BridgeApp, alerts: AlertStandIn) => Promise<void>;
  /** The rows the menu lists afterwards, and whether Claude was revoked (its next tool call is told to sign in). */
  rowsAfter: string[];
  claudeRevoked: boolean;
};

const EXPIRED_SESSION_CALLS: ExpiredSessionCall[] = [
  { call: 'list call', path: CONNECTED_APPS_PATH, act: (app) => openMenu(app), rowsAfter: [CLAUDE_ROW, CLAUDE_CODE_ROW, THIS_MAC_ROW], claudeRevoked: false },
  {
    call: 'revoke call',
    path: REVOKE_PATH,
    act: async (app, alerts) => {
      const revoking = chooseFromMenu(app, CLAUDE_ROW, 'Revoke…');
      await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
      alerts.choose('Revoke');
      await revoking;
    },
    rowsAfter: [CLAUDE_CODE_ROW, THIS_MAC_ROW],
    claudeRevoked: true,
  },
];

test.each(EXPIRED_SESSION_CALLS)(
  'a $call refused because the session expired is made again after a silent session renewal @TS015 @errorPath',
  async ({ path, act, rowsAfter, claudeRevoked }) => {
    // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
    await clearClientRecords();
    const idToken = await ownerIdToken();
    // And Claude and Claude Code are connected (Claude signs in last, so it is listed first).
    const claudeCodeId = await registerClient('Claude Code');
    const claudeCodeFirst = await signIn(claudeCodeId, idToken);
    const claudeFirst = await signIn(CLAUDE_ID, idToken);
    const bridge = await switchableBridge();
    const answers = answerStatuses(bridge, path);
    const alerts = alertStandIn();

    await withLaunchedApp(
      async (launched, keychain) => {
        const { app, browser, logs } = launched;
        // And the app is linked as the owner.
        await linkOwner(launched);
        // And the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac".
        await waitForAppRows(app, [CLAUDE_ROW, CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
        const opensBefore = browser.opened.length;
        const logsBefore = logs.length;
        const views: ConnectedAppsView[] = [];
        app.onConnectedApps((view) => views.push(view));
        const claude = await refreshTokens(CLAUDE_ID, claudeFirst.refresh_token);
        const pairBefore = await storedTokens(keychain);
        const callsBefore = answers.statuses.length;
        // And the bridge's next answer to the app's <call> is a sign-in failure for an expired access token.
        bridge.answerOnceAsExpiredSession(path);

        // When <action>.
        const acting = act(app, alerts);
        // Then the app made the <call> again, once the session was renewed, and the bridge answered it.
        await vi.waitFor(() => expect(answers.statuses[callsBefore + 1]).toBeDefined(), { timeout: LIST_WAIT_MS, interval: 50 });
        await acting;
        // And <outcome>.
        await waitForAppRows(app, rowsAfter, LIST_WAIT_MS);
        if (claudeRevoked) {
          expectInvalidToken(await postMcp(`Bearer ${claude.access_token}`));
          expect(Number(jwtPayload(claude.access_token)['exp']) * 1_000).toBeGreaterThan(Date.now());
        }
        // And the Keychain holds a new token pair for the app, and the app made the <call> again with its new access token:
        // the session was refreshed between the refused call and the repeated one, which the bridge accepted. (Two
        // access tokens minted in the same second can be identical, so the tokens themselves are not compared.)
        expect((await storedTokens(keychain)).refresh_token).not.toBe(pairBefore.refresh_token);
        const refused = nthCallIndex(bridge, path, callsBefore);
        const repeated = nthCallIndex(bridge, path, callsBefore + 1);
        expect(bridge.calledPaths.slice(refused, repeated)).toContain(TOKEN_ENDPOINT_PATH);
        expect(answers.statuses.slice(callsBefore, callsBefore + 2)).toEqual([401, 200]);
        // And no failure line and no failure alert is shown (once the repeated call's answer is shown).
        await vi.waitFor(() => expect(views.length).toBeGreaterThan(0));
        expect(views.filter((view) => view.kind !== 'loaded' || view.refreshFailed)).toEqual([]);
        expect(appRowsShown(app).map(({ line }) => line)).toEqual(rowsAfter);
        expect(alerts.shown).toHaveLength(claudeRevoked ? 1 : 0);
        expect(logs.slice(logsBefore).filter((line) => line.includes(' failed: '))).toEqual([]);
        // And the menu still shows "Linked".
        expect(menuShown(app).lines[0]).toBe('Linked');
        expectStillLinked(app);
        // And Claude Code's next tool call confirms the caller is the owner.
        const claudeCode = await refreshTokens(claudeCodeId, claudeCodeFirst.refresh_token);
        expect(await callTool(claudeCode.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
        // And the browser has not been opened.
        expect(browser.opened).toHaveLength(opensBefore);
      },
      { fetch: answers.fetch, connectedAppsGapMs: SHORT_FETCH_GAP_MS, confirm: alerts.confirm },
    );
  },
);

test('a revoke call refused because the session expired, whose session renewal the bridge refuses, signs out with no revoke-failure alert @TS015 @errorPath', async () => {
  await clearClientRecords();
  // Given Claude is connected and the app is linked as the owner.
  await signIn(CLAUDE_ID, await ownerIdToken());
  const bridge = await switchableBridge();
  const revokes = heldRevokeCalls(bridge);
  const alerts = alertStandIn();

  await withLaunchedApp(
    async (launched, keychain) => {
      const { app, browser } = launched;
      await linkOwner(launched);
      await waitForAppRows(app, [CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      const opensBefore = browser.opened.length;
      const macClientId = await registeredClientId(keychain);
      // And the bridge's next answer to the app's revoke call is a sign-in failure for an expired access token.
      bridge.answerOnceAsExpiredSession(REVOKE_PATH);

      // When the owner revokes Claude, and the bridge ends this Mac's sign-in while the revoke call is on its way, so
      // the session renewal after the refused revoke is refused too.
      let settled = false;
      const revoking = chooseFromMenu(app, CLAUDE_ROW, 'Revoke…').finally(() => (settled = true));
      await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
      alerts.choose('Revoke');
      await revokes.reached;
      await deleteClientRecord(macClientId);
      revokes.release();

      // Then the app signs out as when the bridge ends its sign-in (F003).
      await waitForMenuLines(app, ['Signed out', BRIDGE_ENDED_DETAIL], LIST_WAIT_MS);
      // And no revoke-failure alert is shown: the revoke ends with only the confirmation shown.
      await vi.waitFor(() => expect(settled || alerts.shown.length > 1).toBe(true), { timeout: LIST_WAIT_MS });
      expect(alerts.shown.map(({ message }) => message)).toEqual(['Revoke “Claude”?']);
      await revoking;
      // And the revoke was not made again, and the browser has not been opened.
      expect(revokeCalls(bridge)).toBe(1);
      expect(browser.opened).toHaveLength(opensBefore);
    },
    { fetch: revokes.fetch, connectedAppsGapMs: SHORT_FETCH_GAP_MS, confirm: alerts.confirm },
  );
});

/** One row of @TS016's Examples: how Claude's registration is changed after the menu listed it, and the bridge afterwards. */
type ChangedRegistration = {
  change: string;
  changeRegistration: (appAccessToken: string) => Promise<void>;
  expectBridgeAfterwards: (revokeStatuses: (number | undefined)[], claude: TokenPair) => Promise<void>;
};

const CHANGED_REGISTRATIONS: ChangedRegistration[] = [
  {
    change: 'has been removed from the bridge by the test',
    changeRegistration: () => deleteClientRecord(CLAUDE_ID),
    // The bridge holds no registration for Claude, and the revoke created none.
    expectBridgeAfterwards: async () => expect(await clientRecord(CLAUDE_ID)).toBeUndefined(),
  },
  {
    change: 'has already been revoked by an earlier revoke call',
    // The earlier revoke call is the app's own, made with its access token straight to the bridge.
    changeRegistration: (appAccessToken) => revokeConnectedApp({ bridge: bridgeTarget('emulator'), accessToken: appAccessToken }, clientRecordId(CLAUDE_ID)),
    // The bridge answered the second revoke as done, still holds Claude's registration, and Claude's next tool call is told to sign in.
    expectBridgeAfterwards: async (revokeStatuses, claude) => {
      expect(revokeStatuses).toEqual([200]);
      expect(await clientRecord(CLAUDE_ID)).toBeDefined();
      expectInvalidToken(await postMcp(`Bearer ${claude.access_token}`));
    },
  },
];

test.each(CHANGED_REGISTRATIONS)(
  'revoking an app whose registration $change ends with its row gone and no failure alert @TS016 @errorPath',
  async ({ changeRegistration, expectBridgeAfterwards }) => {
    // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
    await clearClientRecords();
    const idToken = await ownerIdToken();
    // And Claude and Claude Code are connected (Claude signs in last, so it is listed first).
    const claudeCodeId = await registerClient('Claude Code');
    const claudeCodeFirst = await signIn(claudeCodeId, idToken);
    const claudeFirst = await signIn(CLAUDE_ID, idToken);
    const bridge = await switchableBridge();
    const revokes = answerStatuses(bridge, REVOKE_PATH);
    const alerts = alertStandIn();

    // The list is fetched again only after a revoke (the default least gap), so the menu still shows Claude once it is changed.
    await withLaunchedApp(
      async (launched, keychain) => {
        const { app } = launched;
        // And the app is linked as the owner.
        await linkOwner(launched);
        // And the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac".
        await waitForAppRows(app, [CLAUDE_ROW, CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
        const claude = await refreshTokens(CLAUDE_ID, claudeFirst.refresh_token);
        // And Claude's registration <change>.
        await changeRegistration((await storedTokens(keychain)).access_token);
        const recordsBefore = (await clientRecords()).length;

        // When the owner chooses "Revoke…" in Claude's submenu, then "Revoke".
        let settled = false;
        const revoking = chooseFromMenu(app, CLAUDE_ROW, 'Revoke…').finally(() => (settled = true));
        await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
        alerts.choose('Revoke');
        // Then no alert is shown besides the confirmation.
        await vi.waitFor(() => expect(settled || alerts.shown.length > 1).toBe(true), { timeout: LIST_WAIT_MS });
        expect(alerts.shown.map(({ message }) => message)).toEqual(['Revoke “Claude”?']);
        await revoking;
        // And the menu no longer lists Claude, and still lists Claude Code, then "iMessage Fire Bridge for Mac — this Mac".
        await waitForAppRows(app, [CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
        // And the app asked the bridge for the list again after the revoke.
        expect(bridge.calledPaths.lastIndexOf(CONNECTED_APPS_PATH)).toBeGreaterThan(bridge.calledPaths.indexOf(REVOKE_PATH));
        // And <bridge afterwards>: the revoke created no registration either way.
        expect(await clientRecords()).toHaveLength(recordsBefore);
        await expectBridgeAfterwards(revokes.statuses, claude);
        // And Claude Code's next tool call confirms the caller is the owner.
        const claudeCode = await refreshTokens(claudeCodeId, claudeCodeFirst.refresh_token);
        expect(await callTool(claudeCode.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
      },
      { fetch: revokes.fetch, confirm: alerts.confirm },
    );
  },
);

/** The bridge stand-in's fetch, recording, in the order the app made its calls to this path, each answer's HTTP status once answered. */
function answerStatuses(bridge: SwitchableBridge, path: string): { fetch: SwitchableBridge['fetch']; statuses: (number | undefined)[] } {
  const statuses: (number | undefined)[] = [];
  async function fetch(url: string | URL, init?: RequestInit): Promise<Response> {
    if (new URL(url).pathname !== path) return bridge.fetch(url, init);
    const call = statuses.push(undefined) - 1;
    const answer = await bridge.fetch(url, init);
    statuses[call] = answer.status;
    return answer;
  }
  return { fetch, statuses };
}

/** How many calls the app has made to this path so far (answered or not). */
function callsTo(bridge: SwitchableBridge, path: string): number {
  return bridge.calledPaths.filter((called) => called === path).length;
}

/** Where, among all the app's bridge calls, its call to this path numbered n (from 0) was made. */
function nthCallIndex(bridge: SwitchableBridge, path: string, n: number): number {
  const indexes = bridge.calledPaths.flatMap((called, index) => (called === path ? [index] : []));
  const index = indexes[n];
  if (index === undefined) throw new Error(`the app made no call ${n} to ${path}`);
  return index;
}

/** The bridge stand-in's fetch, with the app's revoke calls held before reaching it until released (reached: one is held). */
function heldRevokeCalls(bridge: SwitchableBridge): { fetch: SwitchableBridge['fetch']; reached: Promise<void>; release: () => void } {
  let reachedNow: () => void = () => {};
  let release: () => void = () => {};
  const reached = new Promise<void>((resolve) => (reachedNow = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  async function fetch(url: string | URL, init?: RequestInit): Promise<Response> {
    if (new URL(url).pathname === REVOKE_PATH) {
      reachedNow();
      await released;
    }
    return bridge.fetch(url, init);
  }
  return { fetch, reached, release };
}

/** How many revoke calls the app has made to the bridge (answered or not). */
function revokeCalls(bridge: SwitchableBridge): number {
  return callsTo(bridge, REVOKE_PATH);
}

/** Claude's next tool call (with fresh tokens, as the ones from its sign-in may be past the access-token lifetime) confirms the caller is the owner. */
async function expectClaudeStillWorks(signedIn: TokenPair): Promise<void> {
  const claude = await refreshTokens(CLAUDE_ID, signedIn.refresh_token);
  expect(await callTool(claude.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: CLAUDE_ID });
}

/** The owner opens the menu-bar menu (the tray's menu-will-show) once the shortened least gap between list fetches has passed. */
async function openMenu(app: BridgeApp): Promise<void> {
  await sleep(SHORT_FETCH_GAP_MS);
  app.refreshConnectedApps();
}

function expectStillLinked(app: BridgeApp): void {
  expect(menuShown(app).tooltip).toBe('iMessage Fire Bridge: Linked');
  expect(menuIconShown(app)).toBe('solid');
}
