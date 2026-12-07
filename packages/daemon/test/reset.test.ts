// F007: the owner's reset of the cloud copy, and history that moved backwards. "Reset Cloud Copy…" asks to confirm in a
// warning alert (support's alert stand-in): Cancel changes nothing; Reset wipes every message and chat through the
// bridge's sync.wipe, one call at a time until it says the copy is empty, then loads the Mac's history again from ROWID
// 0 (TS004). A failed wipe call just ends the reset, with no retry: the reset prompt stays, also across a restart, sync
// carries on, and a later reset clears it (TS012); a reset chosen while chat.db cannot be read waits for it, and one the
// Mac sleeps through (a stand-in for the system's power notices) resumes on waking. A Mac restored from an older backup (chat.db's message sequence below
// the app's watermark) gets a catch-up load, deleting nothing, and the reset prompt (TS007). The Mac holds "a small
// history of 500 texts" (small-history.ts); the app's sync calls are read from the stand-in's record of each
// (sync-call-record), and the menu's cloud-copy section is recorded each time the core publishes a change to it.
import { EventEmitter } from 'node:events';
import { renameSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import type { BridgeApp } from '../src/app.js';
import { answerResetAlert, expectNewTextSyncedOnce, expectOtherRecordsUnchanged, historyLoaded, writeForgedMessage, writeOtherRecords } from './history-support.js';
import { expectWipesBeforePushes, linkedWithSmallHistory } from './small-history.js';
import {
  CAPTIONING_ITEM,
  cloudCopy,
  cloudCopyLineShown,
  cloudCopySectionShown,
  LOADING_LINE,
  menuIconShown,
  menuShown,
  recordShown,
  remainingBudgetMs,
  RESET_ITEM,
  RESET_PROMPT,
  resetCanBeChosen,
  resetPromptShown,
  RESETTING,
  SERVER_ERROR_STATUS,
  UP_TO_DATE,
  waitForMenuLines,
} from './support.js';
import { answerFromNth, holdNthAnswer, isWipeCall, PUSH_PROCEDURE, sleepAndWake, stopAndStart, WIPE_PROCEDURE } from './sync-call-record.js';

const SMALL_HISTORY_TEXTS = 500;
// From choosing Reset, or from the restart after the change, the reset or load ends within this long.
const RESET_BUDGET_MS = 60_000;
// Linking, the history load, the reset and the checks after it, with room to spare.
const TEST_TIMEOUT_MS = 180_000;
// After Cancel, the app is checked to have made no wipe call this long later.
const QUIET_MS = 3_000;
// After a failed wipe call, no other is made for this long (past two of sync's 5- and 10-second retries).
const NO_RETRY_MS = 16_000;
// The bridge fails the app's wipe calls from this one of the reset on (its 1st has deleted 400 messages by then).
const FAILING_WIPE = 2;
// Once the restarted app's menu shows "Linked" again, it shows the cloud-copy section within this long.
const SECTION_WAIT_MS = 5_000;
// The older backup holds only the small history's first rows (message sequence value as many).
const BACKUP_ROWS = 300;
const PROMPTED_TOOLTIP = 'iMessage Fire Bridge: Linked, reset recommended';
// The Messages folder's name while it is set aside.
const SET_ASIDE = '.set-aside';

/** What the menu showed at a change to the cloud copy: its line, whether the reset prompt showed, and whether "Reset Cloud Copy…" could be chosen. */
type Shown = { line: string | undefined; prompted: boolean; canReset: boolean | undefined };

const UP_TO_DATE_SHOWN: Shown = { line: UP_TO_DATE, prompted: false, canReset: true };
const PROMPTED_SHOWN: Shown = { line: UP_TO_DATE, prompted: true, canReset: true };

test(
  "Cancel in the reset alert changes nothing; Reset wipes the cloud copy until the bridge says it is empty, then loads the Mac's history again from ROWID 0, leaving every other record as it was @TS004 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, syncCalls, alerts, jane } = linked;
        const { app } = launched;
        await historyLoaded(linked);
        // And the cloud copy holds a forged message, and the bridge holds the bridge's other records.
        const forged = await writeForgedMessage(jane);
        const others = await writeOtherRecords();
        const shown = recordShown(app, shownSection);

        // When the owner chooses "Reset Cloud Copy…", chooses it again while the alert is open (no second alert
        // shows), and then Cancel.
        const cancelledFrom = syncCalls.calls.length;
        await answerResetAlert(app, alerts, 'Cancel', { chooseAgain: true });
        // Then 3 seconds later the app has made no wipe call, the menu is as it was, and the forged message is stored.
        await delay(QUIET_MS);
        expect(syncCalls.calls.slice(cancelledFrom).filter(isWipeCall)).toEqual([]);
        expect([shown, shownSection(app)]).toEqual([[], UP_TO_DATE_SHOWN]);
        expect((await cloudCopy('messages')).has(forged)).toBe(true);

        // When the owner chooses "Reset Cloud Copy…" and then Reset.
        const callsFrom = syncCalls.calls.length;
        const chosenAtMs = await answerResetAlert(app, alerts, 'Reset');
        // Then within 60 seconds the menu showed "Resetting cloud copy…" with the reset prompt and "Reset Cloud Copy…"
        // disabled, then "Loading history… <p>%" lines with no prompt and "Reset Cloud Copy…" enabled, then "Cloud copy
        // up to date" with no prompt.
        await untilShown(shown, UP_TO_DATE_SHOWN, chosenAtMs);
        expect(shown[0]).toEqual({ line: RESETTING, prompted: true, canReset: false });
        const loading = shown.slice(1, -1);
        expect(loading.length).toBeGreaterThan(0);
        expect(loading.filter(({ line, prompted, canReset }) => !LOADING_LINE.test(line ?? '') || prompted || !canReset)).toEqual([]);
        // And the app made more than one wipe call, all before its first push call, which carried the first text.
        const calls = syncCalls.calls.slice(callsFrom);
        expectWipesBeforePushes(calls);
        expect(Math.min(...(calls.find(({ procedure }) => procedure === PUSH_PROCEDURE)?.rowids ?? []))).toBe(history.texts[0]?.rowid);
        // And the cloud copy matches the Mac's Messages database (so the forged message is gone).
        await history.expectCloudCopyMatches();
        // And the bridge's other records are each unchanged, field for field.
        await expectOtherRecordsUnchanged(others);
        // When "+15551234567" texts the owner "After the reset".
        // Then within 5 seconds the cloud copy holds "After the reset" exactly once.
        await expectNewTextSyncedOnce({ history, jane }, 'After the reset');
      },
      () => ({}),
    ),
);

test(
  'a failed wipe call ends the reset with no retry: the menu keeps recommending a reset, also after a restart, sync carries on, and a later reset clears the prompt @TS012 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, keychain, options, syncCalls, alerts, jane } = linked;
        await historyLoaded(linked);
        const shown = recordShown(launched.app, shownSection);
        // And the bridge will answer the app's 2nd wipe call, and any after it, with a server error.
        answerFromNth(syncCalls, WIPE_PROCEDURE, FAILING_WIPE, SERVER_ERROR_STATUS);
        const callsFrom = syncCalls.calls.length;

        // When the owner chooses "Reset Cloud Copy…" and then Reset.
        const chosenAtMs = await answerResetAlert(launched.app, alerts, 'Reset');
        // Then the menu showed "Resetting cloud copy…", then "Cloud copy up to date" with the reset prompt and "Reset
        // Cloud Copy…" enabled, with the attention envelope and a tooltip that says so.
        await untilShown(shown, PROMPTED_SHOWN, chosenAtMs);
        expect(shown.map(({ line }) => line)).toEqual([RESETTING, UP_TO_DATE]);
        expect([menuIconShown(launched.app), menuShown(launched.app).tooltip]).toEqual(['attention', PROMPTED_TOOLTIP]);
        // When "+15551234567" texts the owner "After the failed reset".
        // Then within 5 seconds the cloud copy holds "After the failed reset" exactly once.
        await expectNewTextSyncedOnce({ history, jane }, 'After the failed reset');
        // And 16 seconds later the app has made no wipe call since the failed one, and no push call reloaded the history.
        await delay(NO_RETRY_MS);
        const calls = syncCalls.calls.slice(callsFrom);
        expect(calls.filter(isWipeCall)).toHaveLength(FAILING_WIPE);
        expect(calls.filter(({ rowids }) => rowids.includes(history.texts[0]?.rowid ?? -1))).toEqual([]);
        expect(resetPromptShown(launched.app)).toBe(true);

        // When the bridge answers normally again and the app is restarted.
        syncCalls.answerWith(() => undefined);
        await stopAndStart(
          { launched, keychain, options },
          {
            whilePaused: () => Promise.resolve(),
            resumed: async (_resumedAtMs, { app }) => {
              // Then once the menu shows "Linked" again, it still recommends a reset, with the attention envelope.
              await waitForMenuLines(app, ['Linked']);
              await vi.waitFor(() => expect([shownSection(app), menuIconShown(app)]).toEqual([PROMPTED_SHOWN, 'attention']), { timeout: SECTION_WAIT_MS, interval: 50 });
              // When the owner chooses "Reset Cloud Copy…" and then Reset.
              const again = recordShown(app, shownSection);
              const againAtMs = await answerResetAlert(app, alerts, 'Reset');
              // Then within 60 seconds the menu shows "Cloud copy up to date" with no prompt and the solid envelope.
              await untilShown(again, UP_TO_DATE_SHOWN, againAtMs);
              expect(menuIconShown(app)).toBe('solid');
              // And the cloud copy matches the Mac's Messages database.
              await history.expectCloudCopyMatches();
            },
          },
        );
      },
      () => ({}),
    ),
);

test(
  'a reset the Mac sleeps through resumes on waking: meanwhile the menu still shows it and the cut-short pass is no sync, then the reset finishes @TS004 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  () => {
    const power = new EventEmitter();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    return linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, syncCalls, alerts } = linked;
        const { app } = launched;
        await historyLoaded(linked);
        const shown = recordShown(app, shownSection);
        // And the bridge's answer to the reset's 1st wipe call (which leaves messages to delete) is kept for now.
        const firstWipe = holdNthAnswer(syncCalls, WIPE_PROCEDURE, 1);
        const callsFrom = syncCalls.calls.length;

        // When the owner chooses "Reset Cloud Copy…" and then Reset, and the Mac sleeps while that wipe call is out.
        const chosenAtMs = await answerResetAlert(app, alerts, 'Reset');
        await firstWipe.reached;
        const lastSyncedAt = app.syncHealth?.lastSyncedAt;
        await sleepAndWake(
          { power },
          {
            whilePaused: async () => {
              firstWipe.release();
              // Then while it sleeps the app makes no other wipe call, the menu still shows "Resetting cloud copy…" with
              // the reset prompt and "Reset Cloud Copy…" disabled, and the pass the sleep cut short is not a sync.
              await delay(QUIET_MS);
              expect(syncCalls.calls.slice(callsFrom).filter(isWipeCall)).toHaveLength(1);
              expect(shown).toEqual([{ line: RESETTING, prompted: true, canReset: false }]);
              expect(app.syncHealth?.lastSyncedAt).toBe(lastSyncedAt);
            },
            // When the Mac wakes.
            resumed: async () => {
              // Then within 60 seconds of Reset the menu shows "Cloud copy up to date" with no prompt, the reset's wipe
              // calls all came before its first push call, and the cloud copy matches the Mac's database.
              await untilShown(shown, UP_TO_DATE_SHOWN, chosenAtMs);
              expectWipesBeforePushes(syncCalls.calls.slice(callsFrom));
              await history.expectCloudCopyMatches();
            },
          },
        );
      },
      () => ({}),
      { power },
    );
  },
);

test(
  'a reset chosen while chat.db cannot be read wipes nothing, and runs once chat.db can be read again @TS012 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, options, syncCalls, alerts } = linked;
        await historyLoaded(linked);
        const shown = recordShown(launched.app, shownSection);
        const [callsFrom, logsFrom] = [syncCalls.calls.length, launched.logs.length];
        // And the Mac's Messages folder is set aside, so chat.db cannot be read.
        const { messagesDir } = options.messageSync;
        renameSync(messagesDir, `${messagesDir}${SET_ASIDE}`);

        // When the owner chooses "Reset Cloud Copy…" and then Reset.
        const chosenAtMs = await answerResetAlert(launched.app, alerts, 'Reset');
        // Then the app logs a failed sync pass, having made no wipe call and shown no reset.
        await vi.waitFor(() => expect(launched.logs.slice(logsFrom)).toContainEqual(expect.stringMatching(/^message sync failed/)), { timeout: SECTION_WAIT_MS });
        expect(syncCalls.calls.slice(callsFrom).filter(isWipeCall)).toEqual([]);
        expect(shown).toEqual([]);
        expect((await cloudCopy('messages')).size).toBe(SMALL_HISTORY_TEXTS);

        // When the Messages folder is there again.
        renameSync(`${messagesDir}${SET_ASIDE}`, messagesDir);
        // Then within 60 seconds the menu showed "Resetting cloud copy…" and then "Cloud copy up to date" with no prompt,
        // the reset's wipe calls all came before its first push call, and the cloud copy matches the Mac's database.
        await untilShown(shown, UP_TO_DATE_SHOWN, chosenAtMs);
        expect(shown[0]?.line).toBe(RESETTING);
        expectWipesBeforePushes(syncCalls.calls.slice(callsFrom));
        await history.expectCloudCopyMatches();
      },
      () => ({}),
    ),
);

test(
  'when the Mac is restored from an older backup, the app catches up from ROWID 0 without deleting anything and recommends a reset, while new messages still arrive @TS007 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, keychain, options, jane } = linked;
        await historyLoaded(linked);
        let shown: Shown[] = [];
        await stopAndStart(
          { launched, keychain, options },
          {
            // And with the app stopped, the Mac's Messages database is replaced by an older backup holding only its
            // first 300 rows, whose message sequence value is 300.
            whilePaused: () => Promise.resolve(history.restoreOlderBackup(BACKUP_ROWS)),
            beforeStart: ({ app }) => (shown = recordShown(app, shownSection)),
            // When the app's main process is started again.
            resumed: async (resumedAtMs, restarted) => {
              const { app } = restarted;
              // Then within 60 seconds the menu shows "Cloud copy up to date" with the reset prompt, after "Loading
              // history… <p>%" lines, each with the prompt and "Reset Cloud Copy…" enabled.
              await untilShown(shown, PROMPTED_SHOWN, resumedAtMs);
              const loading = shown.slice(shown.findIndex(({ line }) => LOADING_LINE.test(line ?? '')), -1);
              expect(loading.length).toBeGreaterThan(0);
              expect(loading.filter(({ line, prompted, canReset }) => !LOADING_LINE.test(line ?? '') || !prompted || !canReset)).toEqual([]);
              // And the cloud copy still holds every text of the small history: nothing was deleted.
              expect((await cloudCopy('messages')).size).toBe(SMALL_HISTORY_TEXTS);
              // And the menu's lines after the cloud-copy separator read "Cloud copy up to date", "Cloud copy may be out
              // of date. Reset recommended.", "Reset Cloud Copy…" and "Attachment Captioning…" (the last two can be
              // chosen), with the attention envelope and the tooltip saying a reset is recommended.
              expect(cloudCopySectionShown(app).map(({ line, canBeChosen }) => ({ line, canBeChosen }))).toEqual([
                { line: UP_TO_DATE, canBeChosen: false },
                { line: RESET_PROMPT, canBeChosen: false },
                { line: RESET_ITEM, canBeChosen: true },
                { line: CAPTIONING_ITEM, canBeChosen: true },
              ]);
              expect([menuIconShown(app), menuShown(app).tooltip]).toEqual(['attention', PROMPTED_TOOLTIP]);
              // When "+15551234567" texts the owner "After the restore".
              // Then within 5 seconds the cloud copy holds "After the restore" exactly once.
              await expectNewTextSyncedOnce({ history, jane }, 'After the restore');
            },
          },
        );
      },
      () => ({}),
    ),
);

// What the menu shows now: its cloud-copy line, whether the reset prompt shows, and whether "Reset Cloud Copy…" can be chosen.
function shownSection(app: BridgeApp): Shown {
  return { line: cloudCopyLineShown(app), prompted: resetPromptShown(app), canReset: resetCanBeChosen(app) };
}

// Resolves once the menu has shown this section last, after a change published since; within 60 seconds of `fromMs`.
async function untilShown(shown: Shown[], last: Shown, fromMs: number): Promise<void> {
  await vi.waitFor(() => expect([shown.length > 1, shown.at(-1)]).toEqual([true, last]), { timeout: remainingBudgetMs(fromMs, RESET_BUDGET_MS), interval: 50 });
}
