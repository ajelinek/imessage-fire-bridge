// F007 TSM002 round 2: a rebuild's failed call (TS012). From the rebuild's 2nd wipe call, or its 2nd push call, on, the
// bridge stand-in answers the app's sync calls with a server error or holds them (sync-call-record's answerFromNth),
// with the sync call timeout shortened to 5 seconds (the retry backoff is not); the menu says the rebuild is unfinished
// while the app retries that call alone, and once the stand-in answers again the rebuild finishes. The Mac holds "a
// small history of 500 texts" (small-history.ts), loaded before the scenario (history-support's historyLoaded); the
// cloud copy then holds "a forged message" and the bridge "the bridge's other records" (history-support). The app's sync
// calls are read from the stand-in's record of each, and the menu's cloud-copy lines are recorded at each change the
// core publishes. TS013: the Mac holds the group "Hiking Crew", whose first rows are renames the app sends nothing for
// (small-history.ts's renamesFirst); the app is stopped after the rebuild's wipe call that answered done
// (history-support's heldAfterConfirmedCalls), its saved watermark set back to the wipe's done answer
// (sync-call-record's rewindWatermark, since the app reads the no-call renames chunk and saves its watermark before its
// next call), and restarted (sync-call-record's stopAndStart) while the stand-in answers with a server error.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import {
  chooseRebuildInAlert,
  expectNewTextSyncedOnce,
  expectOtherRecordsUnchanged,
  heldAfterConfirmedCalls,
  HIKING_CREW,
  historyLoaded,
  writeForgedMessage,
  writeOtherRecords,
} from './history-support.js';
import { expectWipesBeforePushes, linkedWithSmallHistory } from './small-history.js';
import {
  cloudCopy,
  cloudCopyLineShown,
  numberShown,
  rebuildCanBeChosen,
  recordCloudCopyLines,
  RELOADING_LINE,
  remainingBudgetMs,
  REMOVED_LINE,
  SERVER_ERROR_STATUS,
  waitForUpToDate,
  type FixtureChat,
  type WrittenMessage,
} from './support.js';
import {
  ANSWERED_STATUS,
  answeredCounts,
  answerFromNth,
  HELD,
  isWipeCall,
  PUSH_PROCEDURE,
  rewindWatermark,
  stopAndStart,
  WIPE_PROCEDURE,
  type SyncCall,
} from './sync-call-record.js';

const SMALL_HISTORY_TEXTS = 500;
// "The sync call timeout", shortened to 5 seconds for TS012.
const CALL_TIMEOUT_MS = 5_000;
// The bridge fails or holds the app's sync calls from the rebuild's 2nd call of the failing kind on.
const FAILING_FROM = 2;
// From choosing Rebuild, the menu says the rebuild is unfinished within this long, and still does this long after.
const UNFINISHED_BUDGET_MS = 30_000;
const STILL_UNFINISHED_AFTER_MS = 30_000;
// Since the call first failed, the app has made it at least this many times: that call and two retries.
const LEAST_TRIES = 3;
// From the bridge answering again, the menu shows the cloud copy up to date within this long.
const RECOVERY_BUDGET_MS = 90_000;
// The history load, the failure's minute, the recovery and the text after it, with room to spare.
const TEST_TIMEOUT_MS = 300_000;
const UNFINISHED = 'Rebuild unfinished: resuming…';
// TS013's group: its renames first, then its texts; the app is stopped after its 2nd confirmed wipe call of the rebuild
// (the 1st removes the texts, the 2nd the chat and answers that the wipe is done).
const GROUP_RENAMES = 250;
const GROUP_TEXTS = 300;
const WIPE_DONE_CALL = 2;
// From choosing Rebuild, the app has made that wipe call within this long; from the start, the menu shows only the
// unfinished line for this long; from the bridge answering again, the menu shows the cloud copy up to date within this
// long.
const WIPE_DONE_BUDGET_MS = 60_000;
const STILL_UNFINISHED_FOR_MS = 20_000;
const RESUMED_BUDGET_MS = 60_000;

/** What the rebuild recorded before the bridge answered again: the menu's cloud-copy lines, and the app's sync calls since Rebuild was chosen. */
type BeforeRecovery = { lines: (string | undefined)[]; rebuildCalls: SyncCall[] };
/**
 * One of TS012's Examples: the failure, the procedure whose 2nd call of the rebuild it starts at, how the stand-in
 * answers from then (a server error, or held), and the check of the next cloud-copy line once the bridge answers again.
 */
type RebuildFailure = { failure: string; procedure: string; answer: number | typeof HELD; expectResumedLine(line: string | undefined, before: BeforeRecovery): void };

const FAILURES: RebuildFailure[] = [
  { failure: 'a wipe call fails', procedure: WIPE_PROCEDURE, answer: SERVER_ERROR_STATUS, expectResumedLine: expectRemovingResumed },
  { failure: 'a wipe call gets no answer', procedure: WIPE_PROCEDURE, answer: HELD, expectResumedLine: expectRemovingResumed },
  { failure: 'a push call of the reload fails', procedure: PUSH_PROCEDURE, answer: SERVER_ERROR_STATUS, expectResumedLine: expectReloadingResumed },
];

test.each(FAILURES)(
  'when $failure, the menu says the rebuild is unfinished while the app retries that call alone, and the rebuild finishes once the bridge answers again @TS012 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  (example) =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, syncCalls, alerts, jane } = linked;
        const { app } = launched;
        await historyLoaded(linked);
        // And the cloud copy holds a forged message.
        const forged = await writeForgedMessage(jane);
        // And the bridge holds the bridge's other records.
        const others = await writeOtherRecords();
        const lines = recordCloudCopyLines(app);
        // And <failure setup>.
        // When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
        let callsFrom = 0;
        const { chosenAtMs } = await chooseRebuildInAlert(app, alerts, () => {
          callsFrom = syncCalls.calls.length;
          answerFromNth(syncCalls, example.procedure, FAILING_FROM, example.answer);
        });
        // Then within 30 seconds the menu shows "Rebuild unfinished: resuming…", and "Rebuild Cloud Copy…" cannot be
        // chosen.
        const unfinishedShown = (): void => expect([cloudCopyLineShown(app), rebuildCanBeChosen(app)]).toEqual([UNFINISHED, false]);
        await vi.waitFor(unfinishedShown, { timeout: remainingBudgetMs(chosenAtMs, UNFINISHED_BUDGET_MS), interval: 50 });
        // And 30 seconds later the menu still shows "Rebuild unfinished: resuming…".
        await delay(STILL_UNFINISHED_AFTER_MS);
        expect(cloudCopyLineShown(app)).toBe(UNFINISHED);
        // And since the call first failed, the app has tried it again at least twice and has made no other sync call.
        const rebuildCalls = syncCalls.calls.slice(callsFrom);
        expectRetriedAlone(rebuildCalls);
        // When "+15551234567" texts the owner "During the failure".
        history.text(jane, { text: 'During the failure' });
        // And the bridge answers the app's sync calls again.
        const recoveredFrom = lines.length;
        const answeredAgainAtMs = Date.now();
        syncCalls.answerWith(() => undefined);
        // Then the next cloud-copy line the menu shows is <resumed line>.
        await vi.waitFor(() => expect(lines.length).toBeGreaterThan(recoveredFrom), { timeout: RECOVERY_BUDGET_MS, interval: 50 });
        example.expectResumedLine(lines[recoveredFrom], { lines: lines.slice(0, recoveredFrom), rebuildCalls });
        // And within 90 seconds the menu shows "Cloud copy up to date".
        await waitForUpToDate(app, remainingBudgetMs(answeredAgainAtMs, RECOVERY_BUDGET_MS));
        // And the cloud copy matches the Mac's Messages database, "During the failure" included, and the forged message
        // is gone.
        await history.expectCloudCopyMatches();
        expect((await cloudCopy('messages')).has(forged)).toBe(false);
        // And the bridge's other records are each unchanged, field for field.
        await expectOtherRecordsUnchanged(others);
        // And all of the rebuild's wipe calls came before its first push call.
        expectWipesBeforePushes(syncCalls.calls.slice(callsFrom));
        // When "+15551234567" texts the owner "After the rebuild".
        // Then within 5 seconds the cloud copy holds "After the rebuild" exactly once.
        await expectNewTextSyncedOnce({ history, jane }, 'After the rebuild');
      },
      () => ({}),
      { callTimeoutMs: CALL_TIMEOUT_MS },
    ),
);

test(
  'after a restart mid-rebuild, the menu says the rebuild is unfinished until the bridge confirms a call, even while the rows it reads carry nothing to send @TS013 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds the group "Hiking Crew", whose first rows are 250 group renames, followed by
    // 300 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: GROUP_TEXTS, renamesFirst: GROUP_RENAMES },
      async (linked, { history, fixture }) => {
        const { launched, keychain, options, syncCalls, alerts } = linked;
        await historyLoaded(linked);
        // And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
        // And the app is stopped after the rebuild's wipe call that answered that the wipe is done.
        const { setup: held } = await chooseRebuildInAlert(launched.app, alerts, () => heldAfterConfirmedCalls(syncCalls, WIPE_DONE_CALL, WIPE_DONE_BUDGET_MS, WIPE_PROCEDURE));
        await held;
        let lines: (string | undefined)[] = [];
        await stopAndStart(
          { launched, keychain, options },
          {
            whilePaused: () => {
              // Before its next (held) call, the app read on through the renames' first chunk, which needs no call; the
              // file goes back to the watermark 0 that the wipe's done answer saved, as if the app stopped right then.
              rewindWatermark(options, { expected: (fixture.renames[MAX_MESSAGES_PER_CALL - 1] as WrittenMessage).rowid, to: 0 });
              // And the bridge will answer the app's sync calls with a server error.
              syncCalls.answerWith(() => SERVER_ERROR_STATUS);
              return Promise.resolve();
            },
            beforeStart: ({ app }) => (lines = recordCloudCopyLines(app)),
            // When the app's main process is started again.
            resumed: async (resumedAtMs, { app }) => {
              // Then the first cloud-copy line the menu shows is "Rebuild unfinished: resuming…", and "Rebuild Cloud
              // Copy…" cannot be chosen.
              await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0), { timeout: STILL_UNFINISHED_FOR_MS, interval: 50 });
              expect([lines[0], rebuildCanBeChosen(app)]).toEqual([UNFINISHED, false]);
              // And 20 seconds later the cloud-copy lines the menu showed since the start are only "Rebuild unfinished:
              // resuming…".
              await delay(remainingBudgetMs(resumedAtMs, STILL_UNFINISHED_FOR_MS));
              expect(lines).toEqual([UNFINISHED]);
              // And the cloud copy holds no messages.
              expect((await cloudCopy('messages')).size).toBe(0);
              // When the bridge answers the app's sync calls again.
              const answeredAgainAtMs = Date.now();
              syncCalls.answerWith(() => undefined);
              // Then the next cloud-copy line the menu shows is "Rebuilding: reloading… <p>%".
              await vi.waitFor(() => expect(lines.length).toBeGreaterThan(1), { timeout: RESUMED_BUDGET_MS, interval: 50 });
              expect(lines[1]).toMatch(RELOADING_LINE);
              // And within 60 seconds the menu shows "Cloud copy up to date".
              await waitForUpToDate(app, remainingBudgetMs(answeredAgainAtMs, RESUMED_BUDGET_MS));
              // And the cloud copy matches the Mac's Messages database, and "Hiking Crew" has the display name of its
              // last rename.
              await history.expectCloudCopyMatches();
              const crew = fixture.chats[0] as FixtureChat;
              expect((await cloudCopy('chats')).get(crew.guid)?.['displayName']).toBe(HIKING_CREW);
            },
          },
        );
      },
      () => ({}),
    ),
);

/**
 * Since the rebuild's call first failed (its first call the bridge did not answer), the app has made it again at least
 * twice and made no other sync call: every call since is of its procedure, over its ROWIDs.
 */
function expectRetriedAlone(rebuildCalls: SyncCall[]): void {
  const sinceFailed = rebuildCalls.slice(rebuildCalls.findIndex(({ status }) => status !== ANSWERED_STATUS));
  expect(sinceFailed.length).toBeGreaterThanOrEqual(LEAST_TRIES);
  const made = sinceFailed.map(({ procedure, rowids }) => ({ procedure, rowids }));
  expect(made).toEqual(made.map(() => made[0]));
}

/**
 * The next line is "Rebuilding: removing old copy… <n> removed", n counting the documents the rebuild's 1st wipe call
 * deleted and more.
 */
function expectRemovingResumed(line: string | undefined, { rebuildCalls }: BeforeRecovery): void {
  const firstDeleted = answeredCounts(rebuildCalls.find(isWipeCall) as SyncCall)['deleted'] ?? 0;
  expect(firstDeleted).toBeGreaterThan(0);
  expect(numberShown(line, REMOVED_LINE)).toBeGreaterThan(firstDeleted);
}

/** The next line is "Rebuilding: reloading… <p>%", p at least the percent the menu showed last before the failure. */
function expectReloadingResumed(line: string | undefined, { lines }: BeforeRecovery): void {
  const before = lines.filter((shown) => RELOADING_LINE.test(shown ?? '')).at(-1);
  expect(before).toBeDefined();
  expect(numberShown(line, RELOADING_LINE)).toBeGreaterThanOrEqual(numberShown(before, RELOADING_LINE));
}
