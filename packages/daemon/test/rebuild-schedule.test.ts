// F007 TSM003: the rebuild schedule (TS006). The owner chooses Weekly or Monthly in the menu's "Rebuild Schedule"
// submenu, which starts nothing, and once the interval has passed since the choice, one rebuild runs on its own, with
// no alert, however many intervals were missed. The Mac is a fixture holding "the fixture history", loaded before the
// scenario (history-support's withHistoryLoaded); the cloud copy then holds "the cloud copy's stray documents" and the
// bridge "the bridge's other records" (history-support). "The Mac's clock" is history-support's test clock, the time
// the app reads as now; the schedule's check runs on each sync pass, so its check timer is the safety poll, shortened
// for the test. "The app is restarted" and "while the Mac sleeps" are sync-call-record's stopAndStart and sleepAndWake
// (a stand-in for the system's power notices). The app's sync calls are read from the stand-in's record of each
// (sync-call-record), the menu's cloud-copy lines as recorded at each change the core publishes (menu-support), and
// alerts from support's alert stand-in. Round 2 (TS016): with "a small history of 500 texts" (small-history.ts) and
// "a forged message" (history-support), the schedule falls due while the app is signed out (F005's stand-in: its
// registration revoked at the bridge as an administrator) and runs once the owner signs in again (the Google stand-in).
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { deleteClientRecord } from '../../function/test/support.js';
import {
  expectCloudCopyRebuilt,
  expectOtherRecordsUnchanged,
  historyLoaded,
  testClock,
  withHistoryLoaded,
  writeForgedMessage,
  writeOtherRecords,
  writeStrayDocuments,
  type LoadedHistory,
  type TestClock,
} from './history-support.js';
import { linkedWithSmallHistory } from './small-history.js';
import {
  chooseFromMenu,
  cloudCopy,
  cloudCopyLineShown,
  DAY_MS,
  menuLinesShown,
  menuShown,
  recordCloudCopyLines,
  registeredClientId,
  RELOADING_LINE,
  remainingBudgetMs,
  REMOVING,
  SCHEDULE_ITEM,
  scheduleSubmenu,
  scheduleSubmenuShown,
  signInFromMenu,
  UP_TO_DATE,
  waitForMenuLines,
  whenSignedOut,
  type LaunchedApp,
  type ScheduleChoice,
} from './support.js';
import { isWipeCall, PUSH_PROCEDURE, sleepAndWake, stopAndStart, type SyncCall, type SyncCallRecord } from './sync-call-record.js';

// The schedule's check timer (the safety poll), shortened for the test.
const SCHEDULE_CHECK_MS = 1_000;
// How far the Mac's clock has moved forward since the history load finished, before the owner chooses.
const BEFORE_CHOICE_DAYS = 40;
// "10 seconds later", the wait before a check that nothing started.
const NOTHING_STARTED_MS = 10_000;
// From the clock passing the interval, the menu shows the cloud copy up to date within this long.
const REBUILD_BUDGET_MS = 90_000;
// The history load, both waits, the restart (or the sign-out and sign-in), the rebuild's budget and the waits after
// it, with room to spare.
const TEST_TIMEOUT_MS = 300_000;
const SMALL_HISTORY_TEXTS = 500;
// TS016: how far the Mac's clock moves forward while the app is signed out (the Weekly rebuild due twice over), and
// after the rebuild that then runs (just short of the interval from its finish).
const SIGNED_OUT_DAYS = 15;
const AFTER_RUN_DAYS = 6;
// The start of each line the menu shows outside Linked while a rebuild is unfinished.
const UNFINISHED_PREFIX = 'Rebuild unfinished';

/**
 * One of TS006's Examples: the choice, how far the clock moves just short of its interval, and how it then passes the
 * interval (days more, awake or while the Mac sleeps).
 */
type ScheduledRun = { choice: ScheduleChoice; justShortDays: number; advance: string; moreDays: number; asleep: boolean };

const SCHEDULED_RUNS: ScheduledRun[] = [
  { choice: 'Weekly', justShortDays: 6, advance: "the Mac's clock moves forward 2 days more, past the interval", moreDays: 2, asleep: false },
  { choice: 'Monthly', justShortDays: 29, advance: "the Mac's clock moves forward 3 days more while the Mac sleeps, and the Mac wakes", moreDays: 3, asleep: true },
  { choice: 'Weekly', justShortDays: 6, advance: "the Mac's clock moves forward 16 days more while the Mac sleeps, and the Mac wakes", moreDays: 16, asleep: true },
];

test.each(SCHEDULED_RUNS)(
  'with the schedule set to $choice, choosing it starts nothing, and once $advance one rebuild runs with no alert @TS006 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  (run) => {
    const clock = testClock();
    const power = new EventEmitter();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds the fixture history.
    // And the app is linked as the owner, and the app's history load has finished.
    return withHistoryLoaded(
      async (loaded) => {
        const { launched, keychain, options, syncCalls, alerts } = loaded;
        // And the cloud copy holds the cloud copy's stray documents.
        const stray = await writeStrayDocuments(loaded.history, loaded.fixture);
        // And the bridge holds the bridge's other records.
        const others = await writeOtherRecords();
        // And the Mac's clock has since moved forward 40 days.
        clock.moveForward(BEFORE_CHOICE_DAYS * DAY_MS);
        // When the owner chooses "<choice>" in the menu's "Rebuild Schedule" submenu.
        const chosenFrom = syncCalls.calls.length;
        await chooseFromMenu(launched.app, SCHEDULE_ITEM, run.choice);
        // Then the submenu reads "Off", "Weekly" and "Monthly", with "<choice>" selected.
        expect(scheduleSubmenuShown(launched.app)).toEqual(scheduleSubmenu(run.choice));
        // And no alert is shown.
        expect(alerts.shown).toEqual([]);
        // And 10 seconds later the app has made no wipe call, and the menu still shows "Cloud copy up to date".
        await expectNothingStarted(launched.app, syncCalls, chosenFrom);
        // When the app is restarted.
        let restartedFrom = 0;
        await stopAndStart(
          { launched, keychain, options },
          {
            whilePaused: () => Promise.resolve(),
            beforeStart: () => {
              restartedFrom = syncCalls.calls.length;
            },
            resumed: async (_resumedAtMs, restarted) => {
              // Then once the menu shows "Linked" again, the "Rebuild Schedule" submenu has "<choice>" selected.
              await waitForMenuLines(restarted.app, ['Linked']);
              await vi.waitFor(() => expect(scheduleSubmenuShown(restarted.app)).toEqual(scheduleSubmenu(run.choice)));
              await expectOneScheduledRebuild({ ...loaded, launched: restarted }, run, { clock, power, restartedFrom });
              // And the cloud copy matches the Mac's Messages database, and the forged message and the message
              // deleted from chat.db are gone.
              await expectCloudCopyRebuilt(loaded, stray);
              // And the bridge's other records are each unchanged, field for field.
              await expectOtherRecordsUnchanged(others);
              // And 10 seconds after the menu shows "Cloud copy up to date", the app has made exactly one run of wipe
              // calls since the restart.
              await delay(NOTHING_STARTED_MS);
              expectOneWipeRun(syncCalls.calls.slice(restartedFrom));
              // And the "Rebuild Schedule" submenu still has "<choice>" selected.
              expect(scheduleSubmenuShown(restarted.app)).toEqual(scheduleSubmenu(run.choice));
            },
          },
        );
      },
      { now: clock.now, power, pollMs: SCHEDULE_CHECK_MS },
    );
  },
);

test(
  'a scheduled rebuild that falls due twice while the app is signed out runs once, with no alert, after the owner signs in again, and the interval starts over from its finish @TS016 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  () => {
    const clock = testClock();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the owner's account exists and is enabled.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    return linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, keychain, syncCalls, alerts, jane } = linked;
        const { app } = launched;
        await historyLoaded(linked);
        // And the cloud copy holds a forged message.
        const forged = await writeForgedMessage(jane);
        // And the owner chose "Weekly" in the menu's "Rebuild Schedule" submenu.
        await chooseFromMenu(app, SCHEDULE_ITEM, 'Weekly');
        // And the app's registration is revoked at the bridge, and the menu then showed "Signed out".
        const signedOut = whenSignedOut(app);
        await deleteClientRecord(await registeredClientId(keychain));
        await waitForMenuLines(app, ['Signed out']);
        const signedOutAtMs = await signedOut;
        // When the Mac's clock moves forward 15 days.
        clock.moveForward(SIGNED_OUT_DAYS * DAY_MS);
        // Then 10 seconds later the app has made no sync call since the menu showed "Signed out".
        await delay(NOTHING_STARTED_MS);
        expect(syncCalls.calls.filter(({ atMs }) => atMs >= signedOutAtMs)).toEqual([]);
        // And the menu shows no "Rebuild unfinished" line, and the forged message is still in the cloud copy.
        expect(menuLinesShown(app).filter(({ line }) => line.startsWith(UNFINISHED_PREFIX))).toEqual([]);
        expect((await cloudCopy('messages')).has(forged)).toBe(true);
        // When the owner chooses "Sign In…" from the menu and signs in with their Google account.
        const lines = recordCloudCopyLines(app);
        const signInFrom = syncCalls.calls.length;
        await signInFromMenu(launched);
        const linkedAtMs = Date.now();
        // Then the menu shows "Linked".
        expect(menuShown(app).lines[0]).toBe('Linked');
        // And within 90 seconds the cloud-copy lines the menu showed include "Rebuilding: removing old copy…" and
        // "Rebuilding: reloading… <p>%", and then "Cloud copy up to date".
        await expectRebuildShown(lines, linkedAtMs);
        // And no alert was shown.
        expect(alerts.shown).toEqual([]);
        // And the cloud copy matches the Mac's Messages database, and the forged message is gone.
        await history.expectCloudCopyMatches();
        expect((await cloudCopy('messages')).has(forged)).toBe(false);
        // And 10 seconds after the menu shows "Cloud copy up to date", the app has made exactly one run of wipe calls
        // since the sign-in.
        await delay(NOTHING_STARTED_MS);
        expectOneWipeRun(syncCalls.calls.slice(signInFrom));
        // And the "Rebuild Schedule" submenu still has "Weekly" selected.
        expect(scheduleSubmenuShown(app)).toEqual(scheduleSubmenu('Weekly'));
        // When the Mac's clock moves forward 6 days.
        const afterRunFrom = syncCalls.calls.length;
        clock.moveForward(AFTER_RUN_DAYS * DAY_MS);
        // Then 10 seconds later the app has made no wipe call since that run, and the menu still shows "Cloud copy up
        // to date".
        await expectNothingStarted(app, syncCalls, afterRunFrom);
      },
      () => ({}),
      { now: clock.now, pollMs: SCHEDULE_CHECK_MS },
    );
  },
);

/**
 * The restarted app's steps from the clock moving just short of the interval: nothing starts; then once the clock
 * passes it (awake, or while the Mac sleeps and then wakes), the menu shows the rebuild's lines and then the cloud copy
 * up to date within the budget, and no alert was shown.
 */
async function expectOneScheduledRebuild(
  { launched: { app }, syncCalls, alerts }: LoadedHistory,
  { justShortDays, moreDays, asleep }: ScheduledRun,
  { clock, power, restartedFrom }: { clock: TestClock; power: EventEmitter; restartedFrom: number },
): Promise<void> {
  // When the Mac's clock moves forward <just short>, just short of the interval.
  const shortFrom = syncCalls.calls.length;
  clock.moveForward(justShortDays * DAY_MS);
  // Then 10 seconds later the app has made no wipe call, and the menu still shows "Cloud copy up to date".
  await expectNothingStarted(app, syncCalls, shortFrom);
  expect(syncCalls.calls.slice(restartedFrom).filter(isWipeCall)).toEqual([]);
  // When <advance>.
  const lines = recordCloudCopyLines(app);
  const passedAtMs = Date.now();
  if (asleep) {
    await sleepAndWake({ power }, { whilePaused: () => Promise.resolve(clock.moveForward(moreDays * DAY_MS)), resumed: () => Promise.resolve() });
  } else {
    clock.moveForward(moreDays * DAY_MS);
  }
  // Then within 90 seconds the cloud-copy lines the menu showed include "Rebuilding: removing old copy…" and
  // "Rebuilding: reloading… <p>%", and then "Cloud copy up to date".
  await expectRebuildShown(lines, passedAtMs);
  // And no alert was shown.
  expect(alerts.shown).toEqual([]);
}

/** Within 90 seconds of `fromMs`, these cloud-copy lines include the rebuild's removing and reloading lines, then up to date. */
function expectRebuildShown(lines: (string | undefined)[], fromMs: number): Promise<void> {
  return vi.waitFor(
    () => {
      const removing = lines.indexOf(REMOVING);
      const reloading = lines.findIndex((line, index) => index > removing && RELOADING_LINE.test(line ?? ''));
      expect([removing >= 0, reloading > removing, lines.at(-1)]).toEqual([true, true, UP_TO_DATE]);
    },
    { timeout: remainingBudgetMs(fromMs, REBUILD_BUDGET_MS), interval: 50 },
  );
}

/** 10 seconds after a step, the app has made no wipe call since `from`, and the menu still shows the cloud copy up to date. */
async function expectNothingStarted(app: LaunchedApp['app'], { calls }: SyncCallRecord, from: number): Promise<void> {
  await delay(NOTHING_STARTED_MS);
  expect([calls.slice(from).filter(isWipeCall), cloudCopyLineShown(app)]).toEqual([[], UP_TO_DATE]);
}

/** The app's calls hold exactly one run of wipe calls: at least one, with no push call between the first and the last. */
function expectOneWipeRun(calls: SyncCall[]): void {
  const first = calls.findIndex(isWipeCall);
  const last = calls.findLastIndex(isWipeCall);
  expect(first).toBeGreaterThanOrEqual(0);
  expect(calls.slice(first, last + 1).filter(({ procedure }) => procedure === PUSH_PROCEDURE)).toEqual([]);
}
