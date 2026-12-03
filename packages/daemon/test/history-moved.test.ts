// F007 TSM004: Messages history that moved backwards. Once "the app's history load has finished" (history-support's
// withHistoryLoaded, on the fixture history), the app is stopped and chat.db no longer matches the app's saved
// position: it is replaced by an older backup holding only its first 900 rows (message sequence value 900), or its
// newest row is replaced at the same ROWID by another text, or the app's watermark file is removed, as on a fresh
// install over a cloud copy that already holds the history (TS007). On the next start the app catches up from ROWID 0
// without deleting anything, and the menu prompts a rebuild (its prompt line, the attention envelope and the tooltip)
// while new texts still arrive; the prompt survives a restart, and the owner's rebuild clears it and brings the cloud
// copy back in line with the Mac. What the menu showed is recorded each time the core publishes a change to the cloud
// copy (menu-support's recordShown); the cloud copy is compared with the one the fixture's rows should give
// (HistoryWriter). Deleting the newest texts on "a small history of <n> texts" (small-history.ts), while the app runs
// and then, with it stopped, the one at its saved position, is no such move: the cloud copy keeps them, the menu stays
// up to date with no prompt, and the restart starts no load (history-support's afterQuietRestart) (TS017). Nor is a
// first-run load's push call sent again, after the bridge stored it but its answer was held past the shortened sync
// call timeout or the app was stopped while it was held (sync-call-record's holdNthAnswer): the retry starts at the
// held call's lowest ROWID, every message is stored once in ROWID order, and no rebuild is prompted (TS018).
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { afterQuietRestart, chooseRebuildInAlert, expectNewTextSyncedOnce, historyLoaded, withHistoryLoaded, type LoadedHistory } from './history-support.js';
import { deleteNewestTexts, linkedWithSmallHistory, ROUND_2_CALL_TIMEOUT_MS } from './small-history.js';
import {
  CAPTIONING_ITEM,
  caughtUp,
  clearCloudCopy,
  cloudCopy,
  cloudCopyLineShown,
  cloudCopySectionShown,
  expectEachStoredOnceInOrder,
  LOADING_LINE,
  menuIconShown,
  menuShown,
  rebuildCanBeChosen,
  REBUILD_ITEM,
  REBUILD_PROMPT,
  rebuildPromptShown,
  recordShown,
  remainingBudgetMs,
  REMOVING,
  SCHEDULE_ITEM,
  SYNC_BUDGET_MS,
  UP_TO_DATE,
  waitForMenuLines,
  waitForUpToDate,
  withCloudCopyReader,
  type LaunchedApp,
  type WrittenMessage,
} from './support.js';
import { holdNthAnswer, PUSH_PROCEDURE, replaceWatermark, stopAndStart, type AnswerHold, type RecordedLinkedApp } from './sync-call-record.js';

// From the start after the change, the menu shows the cloud copy up to date within this long; from choosing Rebuild,
// within the rebuild's.
const CATCH_UP_BUDGET_MS = 60_000;
const REBUILD_BUDGET_MS = 90_000;
// Once the restarted app's menu shows "Linked" again, it shows the cloud-copy section within this long.
const SECTION_WAIT_MS = 5_000;
// The history load, the catch-up, the restarts and the rebuild, with room to spare.
const TEST_TIMEOUT_MS = 300_000;
// The older backup holds only the fixture history's first rows (F007 specs).
const BACKUP_ROWS = 900;
const LINKED_TOOLTIP = 'iMessage Fire Bridge: Linked';
// TS017's small history, how many of its newest texts are deleted while the app runs and, once it is stopped, how many
// more (the text at the saved position), and the messages the cloud copy then holds: the small history's and the two
// new texts.
const SMALL_HISTORY_TEXTS = 500;
const DELETED_WHILE_RUNNING = 3;
const DELETED_WHILE_STOPPED = 1;
const STORED_AFTER_RESTART = SMALL_HISTORY_TEXTS + 2;
// TS017 (deletion) and TS018 (a held answer past the call timeout, then a restart): linking, the small history's load,
// the restart's 10 quiet seconds and the texts around it, with room to spare.
const SMALL_HISTORY_TEST_TIMEOUT_MS = 120_000;
// TS018: the push call of the small history's first-run load whose answer is held, and how long past the shortened sync
// call timeout (small-history.ts) the answer is held.
const HELD_PUSH_CALL = 2;
const PAST_TIMEOUT_MS = 1_000;
const PROMPTED_TOOLTIP = 'iMessage Fire Bridge: Linked, rebuild recommended';
// The menu's lines after the first separator while the rebuild is recommended and the cloud copy is up to date.
const PROMPTED_SECTION = [
  { line: UP_TO_DATE, canBeChosen: false },
  { line: REBUILD_PROMPT, canBeChosen: false },
  { line: REBUILD_ITEM, canBeChosen: true },
  { line: SCHEDULE_ITEM, canBeChosen: true },
  { line: CAPTIONING_ITEM, canBeChosen: true },
];

/** What the menu showed each time the core published a change to the cloud copy. */
type ShownMenu = { line: string | undefined; rebuildCanBeChosen: boolean | undefined; prompted: boolean; icon: string; tooltip: string };
/**
 * One of TS007's Examples: its cause, the change made to the Mac while the app is stopped (giving the replaced row's
 * text, when there is one), and its check of when the menu showed the rebuild prompt.
 */
type MovedHistory = {
  cause: string;
  change(loaded: LoadedHistory): WrittenMessage | undefined;
  expectPromptShown(shown: ShownMenu[], replaced: WrittenMessage | undefined): Promise<void>;
};

const MOVED_HISTORIES: MovedHistory[] = [
  {
    cause: 'the Mac is restored from an older backup',
    // The Mac's Messages database is replaced by an older backup of it holding only its first 900 rows, whose message
    // sequence value is 900.
    change: ({ history }) => void history.restoreOlderBackup(BACKUP_ROWS),
    expectPromptShown: (shown) => Promise.resolve(expectPromptFromFirstLoadingLine(shown)),
  },
  {
    cause: 'the newest message is a different one, as on a new Mac',
    // The Mac's Messages database's newest row is replaced, at the same ROWID, by a text "Different message" from
    // "+15551234567" with a new Messages ID.
    change: ({ history, jane, mac }) => {
      const newest = mac.messages.newestRowid();
      const replaced = history.replaceNewestRow(jane, 'Different message');
      expect(replaced.rowid).toBe(newest);
      return replaced;
    },
    // And the cloud copy holds "Different message".
    expectPromptShown: async (shown, replaced) => {
      expectPromptFromFirstLoadingLine(shown);
      expect((await cloudCopy('messages')).get(replaced?.guid ?? '')?.['text']).toBe('Different message');
    },
  },
  {
    cause: 'the app is installed afresh on a Mac whose history is already in the cloud copy',
    // There is no watermark file.
    change: ({ options }) => void replaceWatermark(options, 'none'),
    // The menu showed no rebuild prompt until "Cloud copy up to date", and shows it from then on.
    expectPromptShown: (shown) => {
      const upToDate = shown.findIndex(({ line }) => line === UP_TO_DATE);
      expect(upToDate).toBeGreaterThan(0);
      expect(shown.slice(0, upToDate).filter(({ prompted }) => prompted)).toEqual([]);
      expect(shown.slice(upToDate).filter(({ prompted }) => !prompted)).toEqual([]);
      return Promise.resolve();
    },
  },
];

test.each(MOVED_HISTORIES)(
  "when $cause, the menu recommends a rebuild while every new message still arrives, and the owner's rebuild brings the copy back in line with the Mac @TS007 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  (moved) =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds the fixture history.
    // And the app is linked as the owner, and the app's history load has finished.
    withHistoryLoaded(async (loaded) => {
      const { launched, keychain, options } = loaded;
      let shown: ShownMenu[] = [];
      let replaced: WrittenMessage | undefined;
      // And the app's main process is stopped.
      await stopAndStart(
        { launched, keychain, options },
        {
          // And <change>.
          whilePaused: () => {
            replaced = moved.change(loaded);
            return Promise.resolve();
          },
          beforeStart: ({ app }) => (shown = recordShown(app, shownMenu)),
          // When the app's main process is started again.
          resumed: async (startedAtMs, restarted) => {
            await expectCaughtUp(restarted.app, shown, startedAtMs);
            // And <prompt shown>.
            await moved.expectPromptShown(shown, replaced);
            await expectPromptedWhileSyncing({ ...loaded, launched: restarted });
            // When the app is restarted.
            await stopAndStart(
              { launched: restarted, keychain, options },
              {
                whilePaused: () => Promise.resolve(),
                resumed: async (_restartedAtMs, again) => {
                  // Then once the menu shows "Linked" again, it still shows "Messages on this Mac changed. Rebuild
                  // recommended." with the attention envelope.
                  await waitForMenuLines(again.app, ['Linked']);
                  await vi.waitFor(() => expect([rebuildPromptShown(again.app), menuIconShown(again.app)]).toEqual([true, 'attention']), { timeout: SECTION_WAIT_MS, interval: 50 });
                  await expectRebuildClearsPrompt({ ...loaded, launched: again });
                },
              },
            );
          },
        },
      );
    }),
);

test(
  "deleting the newest messages on the Mac, including the one at the app's saved position, prompts no rebuild and starts no load, and sync carries on @TS017 @edgePath",
  { timeout: SMALL_HISTORY_TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a small history of 500 texts.
    // And the app is linked as the owner, and its history load has finished.
    linkedWithSmallHistory(
      { texts: SMALL_HISTORY_TEXTS },
      async (linked, { history }) => {
        const { launched, keychain, options, syncCalls, mac, jane } = linked;
        await historyLoaded(linked);
        const shown = recordShown(launched.app, shownMenu);
        // When the newest 3 texts are deleted from the Mac's Messages database.
        const deleted = deleteNewestTexts(history, mac.messages, DELETED_WHILE_RUNNING);
        // And "+15551234567" texts the owner "After the delete".
        // Then within 5 seconds the cloud copy holds "After the delete" exactly once.
        await expectNewTextSyncedOnce({ history, jane }, 'After the delete');
        // And the cloud copy still holds the 3 deleted texts.
        const stored = await cloudCopy('messages');
        expect(deleted.filter(({ guid }) => !stored.has(guid))).toEqual([]);
        // And the cloud-copy lines the menu showed since the delete are only "Cloud copy up to date", and the menu shows
        // no rebuild prompt, with the solid envelope.
        expect(shown.filter(({ line, prompted }) => line !== UP_TO_DATE || prompted)).toEqual([]);
        expect([rebuildPromptShown(launched.app), menuIconShown(launched.app)]).toEqual([false, 'solid']);
        // When the app's main process is stopped.
        // And the newest 1 text, "After the delete", is deleted from the Mac's Messages database.
        // And the app's main process is started again.
        // Then 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the start are
        // only "Cloud copy up to date".
        // And the app has made no push call since the start.
        await afterQuietRestart(
          { launched, keychain, options },
          syncCalls,
          async ({ app }) => {
            // And the menu shows no rebuild prompt, with the solid envelope and the tooltip "iMessage Fire Bridge: Linked".
            expect([rebuildPromptShown(app), menuIconShown(app), menuShown(app).tooltip]).toEqual([false, 'solid', LINKED_TOOLTIP]);
            // When "+15551234567" texts the owner "After the restart".
            // Then within 5 seconds the cloud copy holds "After the restart" exactly once, and the cloud copy holds
            // exactly 502 messages.
            await expectNewTextSyncedOnce({ history, jane }, 'After the restart');
            expect((await cloudCopy('messages')).size).toBe(STORED_AFTER_RESTART);
            // And the menu still shows no rebuild prompt.
            expect(rebuildPromptShown(app)).toBe(false);
          },
          () => void deleteNewestTexts(history, mac.messages, DELETED_WHILE_STOPPED),
        );
      },
      () => ({}),
    ),
);

/**
 * One of TS018's Examples: its cause, and its event once the stand-in keeps the held push call's answer, after which
 * the steps go on with the app as it then runs (the restarted one, when the event restarts it).
 */
type ResentPush = { cause: string; event(linked: RecordedLinkedApp, held: AnswerHold, next: (launched: LaunchedApp) => Promise<void>): Promise<void> };

const RESENT_PUSHES: ResentPush[] = [
  {
    cause: 'its answer timed out',
    // That answer is held past the sync call timeout, and then released.
    event: async ({ launched }, held, next) => {
      await held.reached;
      await delay(ROUND_2_CALL_TIMEOUT_MS + PAST_TIMEOUT_MS);
      held.release();
      await next(launched);
    },
  },
  {
    cause: 'the app stopped before it saved the answer',
    // The app's main process is stopped while that answer is held, and then started again.
    event: async ({ launched, keychain, options }, held, next) => {
      await held.reached;
      await stopAndStart({ launched, keychain, options }, { whilePaused: () => Promise.resolve(held.release()), resumed: (_resumedAtMs, restarted) => next(restarted) });
    },
  },
];

test.each(RESENT_PUSHES)(
  'a first-run load whose push call is sent again after $cause stores every message once and prompts no rebuild @TS018 @edgePath',
  { timeout: SMALL_HISTORY_TEST_TIMEOUT_MS },
  async ({ event }) => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    await clearCloudCopy();
    // And the Mac's Messages database holds a small history of 500 texts.
    // And a test reader is watching the cloud copy.
    // And the bridge's answer to the app's 2nd push call will be held.
    // When the owner links the app to the bridge.
    await withCloudCopyReader((reader) =>
      linkedWithSmallHistory<{ held: AnswerHold }>(
        { texts: SMALL_HISTORY_TEXTS },
        (linked, { history, held }) =>
          // And <event>.
          event(linked, held, async (launched) => {
            const { app } = launched;
            // Then within 60 seconds the menu shows "Cloud copy up to date".
            await waitForUpToDate(app, CATCH_UP_BUDGET_MS);
            // And the cloud copy matches the Mac's Messages database.
            const messages = await caughtUp(reader, history.texts, Date.now(), SYNC_BUDGET_MS);
            await history.expectCloudCopyMatches();
            // And the app's next push call after the held one carried, first, the lowest ROWID the held call carried.
            const pushes = linked.syncCalls.calls.filter(({ procedure }) => procedure === PUSH_PROCEDURE);
            expect(pushes[HELD_PUSH_CALL]?.rowids[0]).toBe(Math.min(...(pushes[HELD_PUSH_CALL - 1]?.rowids ?? [])));
            // And at no point did the test reader see a message stored without every message of a lower ROWID.
            expectEachStoredOnceInOrder(reader, messages, history.texts);
            // And the menu shows no rebuild prompt, with the solid envelope.
            expect([rebuildPromptShown(app), menuIconShown(app)]).toEqual([false, 'solid']);
            // When the app is restarted.
            await stopAndStart(
              { launched, keychain: linked.keychain, options: linked.options },
              {
                whilePaused: () => Promise.resolve(),
                resumed: async (_restartedAtMs, again) => {
                  // Then once the menu shows "Linked" again, it shows "Cloud copy up to date" and no rebuild prompt.
                  await waitForMenuLines(again.app, ['Linked']);
                  await vi.waitFor(() => expect([cloudCopyLineShown(again.app), rebuildPromptShown(again.app)]).toEqual([UP_TO_DATE, false]), { timeout: SECTION_WAIT_MS, interval: 50 });
                },
              },
            );
          }),
        (_app, syncCalls) => ({ held: holdNthAnswer(syncCalls, PUSH_PROCEDURE, HELD_PUSH_CALL) }),
        { callTimeoutMs: ROUND_2_CALL_TIMEOUT_MS },
      ),
    );
  },
);

/**
 * The cloud-copy lines the menu shows after the start include "Loading history… <p>%", with "Rebuild Cloud Copy…" able
 * to be chosen while it does, and within 60 seconds the menu shows "Cloud copy up to date" after them.
 */
async function expectCaughtUp(app: LaunchedApp['app'], shown: ShownMenu[], startedAtMs: number): Promise<void> {
  // Then within 60 seconds the menu shows "Cloud copy up to date".
  await vi.waitFor(
    () => {
      const loading = shown.findIndex(({ line }) => LOADING_LINE.test(line ?? ''));
      expect(loading).not.toBe(-1);
      expect(shown.slice(loading).some(({ line }) => line === UP_TO_DATE)).toBe(true);
      expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE);
    },
    { timeout: remainingBudgetMs(startedAtMs, CATCH_UP_BUDGET_MS), interval: 50 },
  );
  // And the cloud-copy lines the menu shows include "Loading history… <p>%", and "Rebuild Cloud Copy…" can be chosen
  // while it does.
  const loadingShown = shown.filter(({ line }) => LOADING_LINE.test(line ?? ''));
  expect(loadingShown.filter(({ rebuildCanBeChosen: canBeChosen }) => canBeChosen !== true)).toEqual([]);
}

/** The menu showed the rebuild prompt on every cloud-copy line from the first "Loading history… <p>%" line onward. */
function expectPromptFromFirstLoadingLine(shown: ShownMenu[]): void {
  const loading = shown.findIndex(({ line }) => LOADING_LINE.test(line ?? ''));
  expect(loading).not.toBe(-1);
  expect(shown.slice(loading).filter(({ prompted }) => !prompted)).toEqual([]);
}

/**
 * The opened menu prompts the rebuild with the attention envelope and its tooltip, and a new text still reaches the
 * cloud copy, exactly once, within 5 seconds.
 */
async function expectPromptedWhileSyncing(loaded: LoadedHistory): Promise<void> {
  const { app } = loaded.launched;
  // When the owner opens the menu-bar menu.
  // Then the menu's lines after the first separator read, in order: "Cloud copy up to date", "Messages on this Mac
  // changed. Rebuild recommended.", "Rebuild Cloud Copy…", "Rebuild Schedule" (only the last two can be chosen).
  expect(cloudCopySectionShown(app).map(({ line, canBeChosen }) => ({ line, canBeChosen }))).toEqual(PROMPTED_SECTION);
  // And the icon is the attention envelope and the menu-bar tooltip reads "iMessage Fire Bridge: Linked, rebuild
  // recommended".
  expect([menuIconShown(app), menuShown(app).tooltip]).toEqual(['attention', PROMPTED_TOOLTIP]);
  // When "+15551234567" texts the owner "After the change".
  // Then within 5 seconds the cloud copy holds "After the change" exactly once.
  await expectNewTextSyncedOnce(loaded, 'After the change');
}

/**
 * The owner chooses "Rebuild Cloud Copy…" and then Rebuild in the alert: the first menu published after that shows the
 * rebuild's wipe with no prompt, the solid envelope and the Linked tooltip; within 90 seconds the cloud copy is up to
 * date with no prompt, and it matches the Mac.
 */
async function expectRebuildClearsPrompt({ launched: { app }, alerts, history }: LoadedHistory): Promise<void> {
  const shown = recordShown(app, shownMenu);
  // When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
  const { chosenAtMs } = await chooseRebuildInAlert(app, alerts);
  // Then the first menu the app's core publishes after that shows "Rebuilding: removing old copy…" and no rebuild
  // prompt, with the solid envelope and the tooltip "iMessage Fire Bridge: Linked".
  await vi.waitFor(() => expect(shown.length).toBeGreaterThan(0), { timeout: SECTION_WAIT_MS, interval: 50 });
  expect(shown[0]).toMatchObject({ line: REMOVING, prompted: false, icon: 'solid', tooltip: LINKED_TOOLTIP });
  // And within 90 seconds the menu shows "Cloud copy up to date", still with no rebuild prompt.
  await waitForUpToDate(app, remainingBudgetMs(chosenAtMs, REBUILD_BUDGET_MS));
  expect([rebuildPromptShown(app), shown.filter(({ prompted }) => prompted)]).toEqual([false, []]);
  // And the cloud copy matches the Mac's Messages database, "After the change" included.
  await history.expectCloudCopyMatches();
}

// What the menu shows now: its cloud-copy line, whether "Rebuild Cloud Copy…" can be chosen, whether the rebuild prompt
// shows, the icon and the tooltip.
function shownMenu(app: LaunchedApp['app']): ShownMenu {
  return { line: cloudCopyLineShown(app), rebuildCanBeChosen: rebuildCanBeChosen(app), prompted: rebuildPromptShown(app), icon: menuIconShown(app), tooltip: menuShown(app).tooltip };
}
