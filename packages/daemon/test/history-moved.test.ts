// F007 TSM004: Messages history that moved backwards. Once "the app's history load has finished" (history-support's
// withHistoryLoaded, on the fixture history), the app is stopped and chat.db no longer matches the app's saved
// position: it is replaced by an older backup holding only its first 900 rows (message sequence value 900), or its
// newest row is replaced at the same ROWID by another text, or the app's watermark file is removed, as on a fresh
// install over a cloud copy that already holds the history (TS007). On the next start the app catches up from ROWID 0
// without deleting anything, and the menu prompts a rebuild (its prompt line, the attention envelope and the tooltip)
// while new texts still arrive; the prompt survives a restart, and the owner's rebuild clears it and brings the cloud
// copy back in line with the Mac. What the menu showed is recorded each time the core publishes a change to the cloud
// copy (menu-support's recordShown); the cloud copy is compared with the one the fixture's rows should give
// (HistoryWriter).
import { expect, test, vi } from 'vitest';
import { withHistoryLoaded, type LoadedHistory } from './history-support.js';
import {
  chooseFromMenu,
  cloudCopy,
  cloudCopyLineShown,
  cloudCopySectionShown,
  menuIconShown,
  menuShown,
  rebuildCanBeChosen,
  rebuildPromptShown,
  recordShown,
  REBUILD_ITEM,
  REBUILD_PROMPT,
  remainingBudgetMs,
  SCHEDULE_ITEM,
  syncedWithinBudget,
  waitForMenuLines,
  type LaunchedApp,
  type WrittenMessage,
} from './support.js';
import { replaceWatermark, stopAndStart } from './sync-call-record.js';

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
const LOADING_LINE = /^Loading history… \d+%$/;
const UP_TO_DATE = 'Cloud copy up to date';
const REMOVING = 'Rebuilding: removing old copy…';
const LINKED_TOOLTIP = 'iMessage Fire Bridge: Linked';
const PROMPTED_TOOLTIP = 'iMessage Fire Bridge: Linked, rebuild recommended';
// The menu's lines after the first separator while the rebuild is recommended and the cloud copy is up to date.
const PROMPTED_SECTION = [
  { line: UP_TO_DATE, canBeChosen: false },
  { line: REBUILD_PROMPT, canBeChosen: false },
  { line: REBUILD_ITEM, canBeChosen: true },
  { line: SCHEDULE_ITEM, canBeChosen: true },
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
async function expectPromptedWhileSyncing({ launched: { app }, history, jane }: LoadedHistory): Promise<void> {
  // When the owner opens the menu-bar menu.
  // Then the menu's lines after the first separator read, in order: "Cloud copy up to date", "Messages on this Mac
  // changed. Rebuild recommended.", "Rebuild Cloud Copy…", "Rebuild Schedule" (only the last two can be chosen).
  expect(cloudCopySectionShown(app).map(({ line, canBeChosen }) => ({ line, canBeChosen }))).toEqual(PROMPTED_SECTION);
  // And the icon is the attention envelope and the menu-bar tooltip reads "iMessage Fire Bridge: Linked, rebuild
  // recommended".
  expect([menuIconShown(app), menuShown(app).tooltip]).toEqual(['attention', PROMPTED_TOOLTIP]);
  // When "+15551234567" texts the owner "After the change".
  // Then within 5 seconds the cloud copy holds "After the change" exactly once.
  const after = history.text(jane, { text: 'After the change' });
  await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
  expect([...(await cloudCopy('messages')).values()].filter(({ text }) => text === 'After the change')).toHaveLength(1);
}

/**
 * The owner chooses "Rebuild Cloud Copy…" and then Rebuild in the alert: the first menu published after that shows the
 * rebuild's wipe with no prompt, the solid envelope and the Linked tooltip; within 90 seconds the cloud copy is up to
 * date with no prompt, and it matches the Mac.
 */
async function expectRebuildClearsPrompt({ launched: { app }, alerts, history }: LoadedHistory): Promise<void> {
  const shown = recordShown(app, shownMenu);
  // When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
  const rebuilding = chooseFromMenu(app, REBUILD_ITEM);
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  const chosenAtMs = Date.now();
  alerts.choose('Rebuild');
  await rebuilding;
  // Then the first menu the app's core publishes after that shows "Rebuilding: removing old copy…" and no rebuild
  // prompt, with the solid envelope and the tooltip "iMessage Fire Bridge: Linked".
  await vi.waitFor(() => expect(shown.length).toBeGreaterThan(0), { timeout: SECTION_WAIT_MS, interval: 50 });
  expect(shown[0]).toMatchObject({ line: REMOVING, prompted: false, icon: 'solid', tooltip: LINKED_TOOLTIP });
  // And within 90 seconds the menu shows "Cloud copy up to date", still with no rebuild prompt.
  await vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(chosenAtMs, REBUILD_BUDGET_MS), interval: 50 });
  expect([rebuildPromptShown(app), shown.filter(({ prompted }) => prompted)]).toEqual([false, []]);
  // And the cloud copy matches the Mac's Messages database, "After the change" included.
  await history.expectCloudCopyMatches();
}

// What the menu shows now: its cloud-copy line, whether "Rebuild Cloud Copy…" can be chosen, whether the rebuild prompt
// shows, the icon and the tooltip.
function shownMenu(app: LaunchedApp['app']): ShownMenu {
  return { line: cloudCopyLineShown(app), rebuildCanBeChosen: rebuildCanBeChosen(app), prompted: rebuildPromptShown(app), icon: menuIconShown(app), tooltip: menuShown(app).tooltip };
}
