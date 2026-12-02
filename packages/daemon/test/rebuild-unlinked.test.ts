// F007 TSM002 round 2: a rebuild left unfinished while the app is not Linked (TS014). The Mac holds "a small history of
// 500 texts" (small-history.ts), loaded before the scenario (history-support's historyLoaded); the cloud copy then holds
// "a forged message" and the bridge "the bridge's other records" (history-support). The owner rebuilds, and the app is
// stopped after its 1st confirmed wipe call of the rebuild (history-support's heldAfterConfirmedCalls holds its next
// one, which never reaches the bridge) and started again (sync-call-record's stopAndStart) signed out (F005's stand-in:
// its registration revoked at the bridge, done as an administrator while it is stopped) or at the redeploy status (the
// bridge stand-in answering its link as a bridge on the API version one below the app's). Its menu then says the
// rebuild resumes when linked, also after another restart (signed out, that restart's own browser sign-in times out
// first), and the app makes no wipe call; once Linked again (the owner's Sign In… with the Google stand-in, or the
// bridge back on the app's API version and a restart) the rebuild resumes and finishes. The menu is read as the owner
// sees it (menu-support), and the bridge's log from its emulator log.
import { expect, test, vi } from 'vitest';
import { API_VERSION } from '../../function/src/api-contract.js';
import { deleteClientRecord, ownerIdToken } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import type { MenuIcon } from '../src/menu.js';
import { chooseRebuildInAlert, expectOtherRecordsUnchanged, heldAfterConfirmedCalls, historyLoaded, wipedCountsLogged, writeForgedMessage, writeOtherRecords } from './history-support.js';
import { expectWipesBeforePushes, linkedWithSmallHistory } from './small-history.js';
import {
  approveOnConsentPage,
  bridgeLogSize,
  chooseFromMenu,
  cloudCopy,
  cloudCopyLineShown,
  menuIconShown,
  menuLinesShown,
  menuShown,
  onlyPageOpenedAfter,
  rebuildCanBeChosen,
  registeredClientId,
  remainingBudgetMs,
  RESUMES_WHEN_LINKED,
  scheduleSubmenuShown,
  UNFINISHED_SIGN_IN_TIMEOUT_MS,
  waitForMenuLines,
  waitForUpToDate,
  withRestartedApp,
  type LaunchedApp,
  type SwitchableBridge,
} from './support.js';
import { stopAndStart, WIPE_PROCEDURE, type RecordedLinkedApp } from './sync-call-record.js';

const SMALL_HISTORY_TEXTS = 500;
// The app is stopped after its 1st confirmed wipe call of the rebuild, which it has made within this long of Rebuild.
const STOPPED_AFTER_WIPE_CALL = 1;
const WIPE_CALL_BUDGET_MS = 60_000;
// From a start, the menu shows the state's status line within this long.
const STATUS_BUDGET_MS = 15_000;
// From the recovery, the menu shows the cloud copy up to date within this long.
const RECOVERY_BUDGET_MS = 90_000;
// The history load, the restarts and the recovery's budget, with room to spare.
const TEST_TIMEOUT_MS = 300_000;
const UNFINISHED = 'Rebuild unfinished: resuming…';
// The path of the link's first bridge call, which a bridge on another API version refuses.
const LINK_PATH = '/firebase-token';
const BEHIND_VERSION = API_VERSION - 1;

/** A restart's subject: the app as launched, its keychain and its launch options. */
type Restart = Parameters<typeof stopAndStart>[0];
/** What a recovery runs: what starts watching the app before it links again, and the steps once it is Linked again. */
type LinkedAgain = { beforeLink(app: BridgeApp): void; linked(app: BridgeApp, recoveredAtMs: number): Promise<void> };
/**
 * One of TS014's Examples: the state, its cause (while the app is stopped), its status and detail lines, the line the
 * unfinished line follows, its icon, and the recovery that links the app again.
 */
type UnlinkedState = {
  state: string;
  cause(linked: RecordedLinkedApp): void | Promise<void>;
  statusLine: string;
  detailLine: string;
  lineBefore: string;
  icon: MenuIcon;
  recover(restart: Restart, bridge: SwitchableBridge, steps: LinkedAgain): Promise<void>;
};

const UNLINKED_STATES: UnlinkedState[] = [
  {
    state: 'signed out',
    // The app's registration is revoked at the bridge.
    cause: async ({ keychain }) => deleteClientRecord(await registeredClientId(keychain)),
    statusLine: 'Signed out',
    detailLine: 'The bridge ended this sign-in.',
    lineBefore: 'Sign In…',
    icon: 'outline',
    recover: signInAgain,
  },
  {
    state: 'at the redeploy status',
    // The bridge has moved back to an API version one below the app's.
    cause: ({ bridge }) => bridge.answerAsApiVersion(BEHIND_VERSION, LINK_PATH),
    statusLine: 'Needs attention: redeploy the bridge',
    detailLine: `App API v${API_VERSION}, bridge API v${BEHIND_VERSION}.`,
    lineBefore: `App API v${API_VERSION}, bridge API v${BEHIND_VERSION}.`,
    icon: 'attention',
    recover: backOnTheAppsVersion,
  },
];

test.each(UNLINKED_STATES)(
  'while the app is $state with a rebuild unfinished, the menu says it resumes when linked, and once linked again the rebuild finishes @TS014 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  (example) =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the owner's account exists and is enabled.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, keychain, options, syncCalls, alerts, bridge, jane } = linked;
        await historyLoaded(linked);
        // And the cloud copy holds a forged message.
        const forged = await writeForgedMessage(jane);
        // And the bridge holds the bridge's other records.
        const others = await writeOtherRecords();
        const clientId = await registeredClientId(keychain);
        const logOffset = await bridgeLogSize();
        // And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
        // And the app is stopped after its 1st confirmed wipe call of the rebuild.
        const callsFrom = syncCalls.calls.length;
        const { setup: held } = await chooseRebuildInAlert(launched.app, alerts, () =>
          heldAfterConfirmedCalls(syncCalls, STOPPED_AFTER_WIPE_CALL, WIPE_CALL_BUDGET_MS, WIPE_PROCEDURE),
        );
        await held;
        let left: string[] = [];
        await stopAndStart(
          { launched, keychain, options },
          {
            // And <cause>.
            whilePaused: async () => {
              left = await cloudCopyIds();
              await example.cause(linked);
            },
            // When the app's main process is started again.
            resumed: async (resumedAtMs, restarted) => {
              // Then within 15 seconds the menu shows "<status line>" with the detail "<detail line>".
              await waitForMenuLines(restarted.app, [example.statusLine, example.detailLine], remainingBudgetMs(resumedAtMs, STATUS_BUDGET_MS));
              // When the owner opens the menu-bar menu.
              expectResumesWhenLinked(restarted.app, example);
              // And the cloud copy still holds the documents the 1st wipe call left, and the bridge's log holds exactly
              // one "sync wiped" line.
              expect(await cloudCopyIds()).toEqual(left);
              await wipedCountsLogged(logOffset, clientId, STOPPED_AFTER_WIPE_CALL);
              // When the app is restarted.
              await restartedAgain({ launched: restarted, keychain, options }, async (restartedAtMs, again) => {
                // Then once the menu shows "<status line>" again, it still shows "Rebuild unfinished: resumes when
                // linked".
                const statusShown = (): void => expect(menuShown(again.app).lines[0]).toBe(example.statusLine);
                await vi.waitFor(statusShown, { timeout: remainingBudgetMs(restartedAtMs, UNFINISHED_SIGN_IN_TIMEOUT_MS + STATUS_BUDGET_MS), interval: 50 });
                expect(menuLinesShown(again.app)).toContainEqual({ line: RESUMES_WHEN_LINKED, canBeChosen: false });
                // When <recovery>.
                let lines: string[] = [];
                await example.recover({ launched: again, keychain, options }, bridge, {
                  beforeLink: (app) => (lines = recordLinkedCloudCopyLines(app)),
                  linked: async (app, recoveredAtMs) => {
                    // Then the menu shows "Linked", and the first cloud-copy line it shows is "Rebuild unfinished:
                    // resuming…".
                    await waitForMenuLines(app, ['Linked'], STATUS_BUDGET_MS);
                    await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0), { timeout: STATUS_BUDGET_MS, interval: 50 });
                    expect(lines[0]).toBe(UNFINISHED);
                    // And within 90 seconds the menu shows "Cloud copy up to date".
                    await waitForUpToDate(app, remainingBudgetMs(recoveredAtMs, RECOVERY_BUDGET_MS));
                    // And the cloud copy matches the Mac's Messages database, and the forged message is gone.
                    await history.expectCloudCopyMatches();
                    expect((await cloudCopy('messages')).has(forged)).toBe(false);
                    // And the bridge's other records are each unchanged, field for field.
                    await expectOtherRecordsUnchanged(others);
                    // And all of the rebuild's wipe calls came before its first push call.
                    expectWipesBeforePushes(syncCalls.calls.slice(callsFrom));
                  },
                });
              });
            },
          },
        );
      },
      () => ({}),
    ),
);

/**
 * The menu as the owner opens it: the line right after <line before> reads "Rebuild unfinished: resumes when linked"
 * and cannot be chosen, and a separator follows it; it shows no other cloud-copy line, no "Rebuild Cloud Copy…" and no
 * "Rebuild Schedule"; and the tooltip and icon are the state's own.
 */
function expectResumesWhenLinked(app: BridgeApp, { statusLine, lineBefore, icon }: UnlinkedState): void {
  const lines = menuLinesShown(app);
  const after = lines.findIndex(({ line }) => line === lineBefore) + 1;
  expect(after).toBeGreaterThan(0);
  expect(lines.slice(after, after + 2)).toEqual([{ line: RESUMES_WHEN_LINKED, canBeChosen: false }, { line: '(separator)' }]);
  expect([cloudCopyLineShown(app), rebuildCanBeChosen(app), scheduleSubmenuShown(app)]).toEqual([undefined, undefined, undefined]);
  expect([menuShown(app).tooltip, menuIconShown(app)]).toEqual([`iMessage Fire Bridge: ${statusLine}`, icon]);
}

/**
 * "The app is restarted": stopped, and started again on the same keychain and Mac; then the steps run on it. With no
 * sign-in in the Keychain, the start opens the browser, and once that sign-in (which no one finishes) times out, it
 * shows "Signed out" and rejects, as main.ts's start logs; that rejection is not the test's failure.
 */
async function restartedAgain({ launched, keychain, options }: Restart, steps: (restartedAtMs: number, again: LaunchedApp) => Promise<void>): Promise<void> {
  await launched.app.stop();
  await withRestartedApp(
    keychain,
    async (again) => {
      const restartedAtMs = Date.now();
      await again.app.start().catch(() => undefined);
      await steps(restartedAtMs, again);
    },
    { ...options, signInTimeoutMs: UNFINISHED_SIGN_IN_TIMEOUT_MS },
  );
}

/** The owner chooses "Sign In…" from the menu and signs in with their Google account. */
async function signInAgain({ launched: { app, browser } }: Restart, _bridge: SwitchableBridge, { beforeLink, linked }: LinkedAgain): Promise<void> {
  beforeLink(app);
  const opensBefore = browser.opened.length;
  const recoveredAtMs = Date.now();
  const signingIn = chooseFromMenu(app, 'Sign In…');
  const consentUrl = await vi.waitFor(() => onlyPageOpenedAfter(browser, opensBefore), { timeout: UNFINISHED_SIGN_IN_TIMEOUT_MS });
  await approveOnConsentPage(await (await fetch(consentUrl)).text(), await ownerIdToken());
  await signingIn;
  await linked(app, recoveredAtMs);
}

/** The bridge is back on the app's API version, and the app's main process is stopped and started again. */
function backOnTheAppsVersion(restart: Restart, bridge: SwitchableBridge, { beforeLink, linked }: LinkedAgain): Promise<void> {
  bridge.answerAgain();
  return stopAndStart(restart, {
    whilePaused: () => Promise.resolve(),
    beforeStart: ({ app }) => beforeLink(app),
    resumed: (recoveredAtMs, { app }) => linked(app, recoveredAtMs),
  });
}

/**
 * The cloud-copy line the menu shows while linked, each time the core publishes a status or a change to the cloud
 * copy's view, in order (none while it shows none).
 */
function recordLinkedCloudCopyLines(app: BridgeApp): string[] {
  const lines: string[] = [];
  const record = (): void => {
    const line = cloudCopyLineShown(app);
    if (app.status?.state === 'linked' && line !== undefined) lines.push(line);
  };
  app.onStatus(record);
  app.onCloudCopy(record);
  return lines;
}

/** The IDs of the documents the cloud copy holds, messages then chats, each sorted. */
async function cloudCopyIds(): Promise<string[]> {
  const [messages, chats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
  return [...[...messages.keys()].sort(), ...[...chats.keys()].sort()];
}
