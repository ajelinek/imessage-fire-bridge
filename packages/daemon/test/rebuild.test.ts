// F007 TSM002: the rebuild. The owner chooses "Rebuild Cloud Copy…" and confirms it in the warning alert (support's
// alert stand-in, which records each alert), and the app deletes every message and chat in the cloud copy through the
// bridge's sync.wipe, one call at a time, then loads the Mac's history again from ROWID 0 (TS004). The Mac is a fixture
// holding "the fixture history", loaded before the scenario (history-support's withHistoryLoaded); the cloud copy then
// holds "the cloud copy's stray documents" and the bridge "the bridge's other records" (history-support), watched by an
// administrator's outbox listener. The app's sync calls are read from the stand-in's record of each (sync-call-record),
// which also keeps the answer to the 2nd wipe call until the step releases it; the menu's cloud-copy line, and whether
// "Rebuild Cloud Copy…" could be chosen, are recorded at each change the core publishes; the bridge's log is read from
// its emulator log. If the app is stopped partway (TS005: after its 1st confirmed wipe call or its 2nd confirmed push
// call of the rebuild, history-support's stand-in holding its next call), its next start says the rebuild is
// unfinished and finishes it.
import { expect, test, vi } from 'vitest';
import {
  expectOtherRecordsUnchanged,
  heldAfterConfirmedCalls,
  STALE_NAME,
  withHistoryLoaded,
  withOutboxListener,
  writeOtherRecords,
  writeStrayDocuments,
  type LoadedHistory,
  type StrayDocuments,
} from './history-support.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  chooseFromMenu,
  cloudCopy,
  cloudCopyLineShown,
  rebuildCanBeChosen,
  REBUILD_ITEM,
  registeredClientId,
  remainingBudgetMs,
  syncedWithinBudget,
  type AlertStandIn,
  type LaunchedApp,
} from './support.js';
import { answeredCounts, holdAnswer, PUSH_PROCEDURE, stopAndStart, WIPE_PROCEDURE, type SyncCall, type SyncCallRecord } from './sync-call-record.js';

// From choosing Rebuild, the menu shows the cloud copy up to date within this long.
const REBUILD_BUDGET_MS = 90_000;
// The history load, the rebuild's budget and the text after it, with room to spare.
const TEST_TIMEOUT_MS = 240_000;
const UP_TO_DATE = 'Cloud copy up to date';
const REMOVING = 'Rebuilding: removing old copy…';
const REMOVED_LINE = /^Rebuilding: removing old copy… ([\d,]+) removed$/;
const RELOADING_LINE = /^Rebuilding: reloading… (\d+)%$/;
const MAX_RELOADING_PERCENT = 99;
// A wipe call deletes at most this many documents (F007 overview "The wipe procedure").
const MAX_WIPED_PER_CALL = 400;
// The rebuild alert (F007 overview "Rebuild alert").
const REBUILD_ALERT = {
  type: 'warning',
  message: 'Rebuild the cloud copy?',
  detail:
    'Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed.',
  buttons: ['Cancel', 'Rebuild'],
  defaultId: 0,
  cancelId: 0,
};
// The app's 2nd wipe call of the rebuild is the one whose answer is held.
const HELD_WIPE_CALL = 2;
// The first cloud-copy line after a start that finds a rebuild unfinished (TS005).
const UNFINISHED = 'Rebuild unfinished: resuming…';
// The menu's numbers are formatted for en-US (F007 specs), as "1,104 removed".
const COUNT_LOCALE = 'en-US';

/** What the menu showed each time the core published a change to the cloud copy: its line, and whether "Rebuild Cloud Copy…" could be chosen. */
type ShownSection = { line: string | undefined; rebuildCanBeChosen: boolean | undefined };
/**
 * What the rebuild's steps recorded: the documents the cloud copy held just before (all of which the rebuild removes),
 * the app's sync calls since the owner chose Rebuild, what the menu showed meanwhile, and where the bridge's log stood.
 */
type RebuildRecord = { removed: number; rebuildCalls: SyncCall[]; shown: ShownSection[]; logOffset: number };
/** What a restart during the rebuild recorded (TS005): what the menu showed before the stop and after the start, and the restarted app's sync calls. */
type ResumedRecord = { shownBeforeStop: ShownSection[]; shown: ShownSection[]; calls: SyncCall[] };
/**
 * One of TS005's Examples: the rebuild's phase, the call it is stopped after (the app's nth confirmed call of this
 * procedure since the owner chose Rebuild), and its checks of the restarted app's next line and wipe calls.
 */
type RebuildStop = {
  phase: string;
  stoppedAfter: string;
  procedure: string;
  confirmed: number;
  expectNextLine(resumed: ResumedRecord): void;
  expectWipeCalls(calls: SyncCall[]): void;
};

const REBUILD_STOPS: RebuildStop[] = [
  {
    phase: 'removing old copy',
    stoppedAfter: '1st confirmed wipe call of the rebuild',
    procedure: WIPE_PROCEDURE,
    confirmed: 1,
    expectNextLine: expectRemovingResumed,
    expectWipeCalls: (calls) => void expectWipesFirst(calls),
  },
  {
    phase: 'reload',
    stoppedAfter: '2nd confirmed push call of the rebuild',
    procedure: PUSH_PROCEDURE,
    confirmed: 2,
    expectNextLine: expectReloadingResumed,
    expectWipeCalls: (calls) => expect(calls.filter(({ procedure }) => procedure === WIPE_PROCEDURE)).toEqual([]),
  },
];

test(
  'the owner rebuilds the cloud copy from the menu, which replaces every message and chat with a fresh copy from the Mac and leaves every other record as it was @TS004 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds the fixture history.
    // And the app is linked as the owner, and the app's history load has finished.
    withHistoryLoaded(async (loaded) => {
      // And the cloud copy holds the cloud copy's stray documents.
      const stray = await writeStrayDocuments(loaded.history, loaded.fixture);
      // And the bridge holds the bridge's other records.
      const others = await writeOtherRecords();
      // And an outbox listener is open.
      await withOutboxListener(async (outboxChanges) => {
        const rebuild = await rebuildFromMenu(loaded);
        await expectCloudCopyRebuilt(loaded, stray);
        // And the bridge's other records are each unchanged, field for field, and the outbox listener saw no change.
        await expectOtherRecordsUnchanged(others);
        expect(outboxChanges).toEqual([]);
        await expectRebuildRecorded(loaded, rebuild);
      });
      await expectSyncingAfterRebuild(loaded);
    }),
);

test.each(REBUILD_STOPS)(
  "the owner quits during a rebuild's $phase (stopped after its $stoppedAfter), and on the next start the menu says the rebuild is unfinished, and it finishes with nothing lost @TS005 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  (stop) =>
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds the fixture history.
    // And the app is linked as the owner, and the app's history load has finished.
    withHistoryLoaded(async (loaded) => {
      const { launched, keychain, options, syncCalls, history, jane } = loaded;
      // And the cloud copy holds the cloud copy's stray documents.
      const stray = await writeStrayDocuments(history, loaded.fixture);
      // And the bridge holds the bridge's other records.
      const others = await writeOtherRecords();
      // And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
      // And the app is stopped after its <stopped after>.
      const shownBeforeStop = await rebuildUntilStopped(loaded, stop);
      let shown: ShownSection[] = [];
      let callsFrom = 0;
      await stopAndStart(
        { launched, keychain, options },
        {
          // (The stand-in passes the app's calls on again once it is stopped.)
          // And "+15551234567" texts the owner "While the app was stopped".
          whilePaused: () => {
            syncCalls.answerWith(() => undefined);
            history.text(jane, { text: 'While the app was stopped' });
            return Promise.resolve();
          },
          beforeStart: (restarted) => {
            shown = recordShownSections(restarted.app);
            callsFrom = syncCalls.calls.length;
          },
          // When the app's main process is started again.
          resumed: async (resumedAtMs, restarted) => {
            // Then the first cloud-copy line the menu shows is "Rebuild unfinished: resuming…", and "Rebuild Cloud
            // Copy…" cannot be chosen.
            await vi.waitFor(() => expect(shown.length).toBeGreaterThan(1), { timeout: remainingBudgetMs(resumedAtMs, REBUILD_BUDGET_MS), interval: 50 });
            expect(shown[0]).toEqual({ line: UNFINISHED, rebuildCanBeChosen: false });
            // And within 90 seconds the menu shows "Cloud copy up to date".
            await vi.waitFor(() => expect(cloudCopyLineShown(restarted.app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(resumedAtMs, REBUILD_BUDGET_MS), interval: 50 });
            // And the next cloud-copy line the menu shows is <resumed line>.
            const calls = syncCalls.calls.slice(callsFrom);
            stop.expectNextLine({ shownBeforeStop, shown, calls });
            // And the cloud copy matches the Mac's Messages database, "While the app was stopped" included.
            // And the forged message and the message deleted from chat.db are gone.
            await expectCloudCopyRebuilt(loaded, stray);
            // And the bridge's other records are each unchanged, field for field.
            await expectOtherRecordsUnchanged(others);
            // And the app's wipe calls since the start <wipe calls>.
            stop.expectWipeCalls(calls);
            // When "+15551234567" texts the owner "After the rebuild".
            // Then within 5 seconds the cloud copy holds "After the rebuild" exactly once.
            await expectSyncingAfterRebuild({ ...loaded, launched: restarted });
          },
        },
      );
    }),
);

/**
 * The rebuild's steps, up to the menu showing the cloud copy up to date: the owner chooses "Rebuild Cloud Copy…", the
 * alert is checked, the owner chooses Rebuild, and "During the rebuild" is texted while the 2nd wipe call's answer is
 * held.
 */
async function rebuildFromMenu({ launched: { app }, alerts, syncCalls, history, jane }: LoadedHistory): Promise<RebuildRecord> {
  const shown = recordShownSections(app);
  const [storedMessages, storedChats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
  const logOffset = await bridgeLogSize();
  // When the owner chooses "Rebuild Cloud Copy…" from the menu.
  const rebuilding = chooseFromMenu(app, REBUILD_ITEM);
  // Then a confirmation alert of type warning shows the message "Rebuild the cloud copy?".
  // And its detail reads "Every message and chat in the cloud copy is deleted, then loaded again from this Mac. …".
  // And its buttons are "Cancel", the default and cancel button, and "Rebuild".
  await expectRebuildAlert(alerts);
  // When the owner chooses "Rebuild".
  // And "+15551234567" texts the owner "During the rebuild" while the bridge's answer to the app's 2nd wipe call is
  // held, and that answer is then released.
  const callsBefore = syncCalls.calls.length;
  const answer = holdWipeAnswer(syncCalls, HELD_WIPE_CALL);
  const chosenAtMs = Date.now();
  alerts.choose('Rebuild');
  await rebuilding;
  await answer.reached;
  history.text(jane, { text: 'During the rebuild' });
  answer.release();
  // Then within 90 seconds the menu shows "Cloud copy up to date".
  await vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(chosenAtMs, REBUILD_BUDGET_MS), interval: 50 });
  return { removed: storedMessages.size + storedChats.size, rebuildCalls: syncCalls.calls.slice(callsBefore), shown, logOffset };
}

/**
 * TS005's rebuild, up to the stop: the owner chooses "Rebuild Cloud Copy…" and then Rebuild in the alert, and the app's
 * next call after its nth confirmed call of the stop's procedure since is held (the caller then stops the app). Gives
 * what the menu showed until then.
 */
async function rebuildUntilStopped({ launched: { app }, alerts, syncCalls }: LoadedHistory, { procedure, confirmed }: RebuildStop): Promise<ShownSection[]> {
  const shown = recordShownSections(app);
  const rebuilding = chooseFromMenu(app, REBUILD_ITEM);
  await expectRebuildAlert(alerts);
  const held = heldAfterConfirmedCalls(syncCalls, confirmed, REBUILD_BUDGET_MS, procedure);
  alerts.choose('Rebuild');
  await rebuilding;
  await held;
  return [...shown];
}

/**
 * The cloud copy matches the Mac's Messages database (every text written meanwhile included), and every stray document
 * is gone or replaced by what chat.db holds.
 */
async function expectCloudCopyRebuilt({ history }: LoadedHistory, { forged, deletedFromChatDb, staleChat, emptied }: StrayDocuments): Promise<void> {
  // And the cloud copy matches the Mac's Messages database, "During the rebuild" included.
  await history.expectCloudCopyMatches();
  // And the forged message and the message deleted from chat.db are gone, "Hiking Crew" has its display name from
  // chat.db, and the emptied text has its love again.
  const [messages, chats] = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
  expect([messages.has(forged), messages.has(deletedFromChatDb)]).toEqual([false, false]);
  expect(chats.get(staleChat)?.['displayName']).not.toBe(STALE_NAME);
  expect((messages.get(emptied)?.['reactions'] as { type: string }[] | undefined)?.map(({ type }) => type)).toContain('love');
}

/** What the rebuild's steps recorded: the menu's lines, the app's wipe calls before its push calls, and the bridge's lines. */
async function expectRebuildRecorded({ keychain }: LoadedHistory, { removed, rebuildCalls, shown, logOffset }: RebuildRecord): Promise<void> {
  // And the cloud-copy lines the menu showed were "Rebuilding: removing old copy…", then "Rebuilding: removing old
  // copy… <n> removed" lines whose count only rose and ended at the number of documents the bridge deleted, then
  // "Rebuilding: reloading… <p>%" lines whose percent never fell and was never above 99, then "Cloud copy up to date".
  // And while the menu showed a "Rebuilding:" line, "Rebuild Cloud Copy…" could not be chosen.
  expectRebuildProgress(shown, removed);
  // And the app made more than one wipe call, one at a time, all of them before the rebuild's first push call.
  const wipes = expectWipesFirst(rebuildCalls);
  // And the bridge's log holds, for each wipe call, a line "sync wiped: messages=<n> chats=<n> client=<the app's
  // client ID>", each line counting at most 400 documents.
  const logged = await wipedCountsLogged(logOffset, await registeredClientId(keychain), wipes.length);
  expect(logged.filter((count) => count > MAX_WIPED_PER_CALL)).toEqual([]);
  expect(logged.reduce((sum, count) => sum + count, 0)).toBe(removed);
}

/**
 * After the rebuild, live sync goes on: a new text is stored within 5 seconds, exactly once, and the menu shows the
 * cloud copy up to date with "Rebuild Cloud Copy…" enabled again.
 */
async function expectSyncingAfterRebuild({ launched: { app }, history, jane }: LoadedHistory): Promise<void> {
  // When "+15551234567" texts the owner "After the rebuild".
  const after = history.text(jane, { text: 'After the rebuild' });
  // Then within 5 seconds the cloud copy holds "After the rebuild" exactly once.
  await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
  const texts = [...(await cloudCopy('messages')).values()].filter(({ text }) => text === 'After the rebuild');
  expect(texts).toHaveLength(1);
  // And the menu shows "Cloud copy up to date" and "Rebuild Cloud Copy…" can be chosen again.
  expect([cloudCopyLineShown(app), rebuildCanBeChosen(app)]).toEqual([UP_TO_DATE, true]);
}

/** The rebuild alert, shown once, as the overview words it. */
async function expectRebuildAlert(alerts: AlertStandIn): Promise<void> {
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  expect(alerts.shown[0]).toEqual(REBUILD_ALERT);
}

/** Has the stand-in keep the bridge's answer to the app's nth wipe call from now on, until it is released. */
function holdWipeAnswer(syncCalls: SyncCallRecord, nth: number): ReturnType<typeof holdAnswer> {
  const answer = holdAnswer();
  let wipes = 0;
  syncCalls.answerWith((_index, { procedure }) => (procedure === WIPE_PROCEDURE && ++wipes === nth ? answer.hold : undefined));
  return answer;
}

/**
 * The restarted app's next line, after the unfinished one, is "Rebuilding: removing old copy… <n> removed" with n its
 * own first confirmed wipe call's deletes, and the removed lines end at the documents its own wipe calls deleted: only
 * this run's deletes count.
 */
function expectRemovingResumed({ shown, calls }: ResumedRecord): void {
  const deleted = calls.filter(({ procedure }) => procedure === WIPE_PROCEDURE).map((call) => answeredCounts(call)['deleted'] ?? 0);
  expect(shown[1]?.line).toBe(`${REMOVING} ${(deleted[0] ?? 0).toLocaleString(COUNT_LOCALE)} removed`);
  expect(shownNumbers(shown, REMOVED_LINE).at(-1)).toBe(deleted.reduce((sum, count) => sum + count, 0));
}

/**
 * The restarted app's next line, after the unfinished one, is "Rebuilding: reloading… <p>%", with p at least the
 * percent the menu last showed before the stop.
 */
function expectReloadingResumed({ shownBeforeStop, shown }: ResumedRecord): void {
  const before = shownNumbers(shownBeforeStop, RELOADING_LINE).at(-1);
  const next = shownNumbers(shown.slice(1, 2), RELOADING_LINE);
  expect([before !== undefined, next.length]).toEqual([true, 1]);
  expect(next[0]).toBeGreaterThanOrEqual(before ?? Number.POSITIVE_INFINITY);
}

/**
 * The app's calls since it chose Rebuild: more than one wipe call, each made once the one before it was answered, and
 * every one before the first push call. Gives the wipe calls.
 */
function expectWipesFirst(calls: SyncCall[]): SyncCall[] {
  const wipes = calls.filter(({ procedure }) => procedure === WIPE_PROCEDURE);
  const firstPush = calls.findIndex(({ procedure }) => procedure === PUSH_PROCEDURE);
  expect(wipes.length).toBeGreaterThan(1);
  expect(calls.slice(0, firstPush)).toEqual(wipes);
  expect(wipes.slice(1).filter((wipe, index) => wipe.atMs < (wipes[index]?.answeredAtMs ?? Number.POSITIVE_INFINITY))).toEqual([]);
  return wipes;
}

/**
 * The bridge's "sync wiped" lines for the app's client: one per wipe call, each with its messages and chats counts;
 * gives each line's total.
 */
function wipedCountsLogged(logOffset: number, clientId: string, wipeCalls: number): Promise<number[]> {
  const line = new RegExp(`sync wiped: messages=(\\d+) chats=(\\d+) client=${clientId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
  return bridgeLogLinesWithin(logOffset, (lines) => {
    const counts = lines.flatMap((text) => {
      const match = line.exec(text);
      return match === null ? [] : [Number(match[1]) + Number(match[2])];
    });
    expect(counts).toHaveLength(wipeCalls);
    return counts;
  });
}

/** The cloud-copy line and whether "Rebuild Cloud Copy…" could be chosen, each time the core publishes a change. */
function recordShownSections(app: LaunchedApp['app']): ShownSection[] {
  const shown: ShownSection[] = [];
  app.onCloudCopy(() => shown.push({ line: cloudCopyLineShown(app), rebuildCanBeChosen: rebuildCanBeChosen(app) }));
  return shown;
}

/**
 * The recorded lines: "Rebuilding: removing old copy…", then removed lines whose count only rose and ended at the
 * documents removed, then reloading lines whose percent never fell and never passed 99, then up to date; and while a
 * "Rebuilding:" line showed, "Rebuild Cloud Copy…" could not be chosen.
 */
function expectRebuildProgress(shown: ShownSection[], removed: number): void {
  const lines = shown.map(({ line }) => line ?? '');
  const counts = shownNumbers(shown, REMOVED_LINE);
  const percents = shownNumbers(shown, RELOADING_LINE);
  expect(lines).toEqual([REMOVING, ...lines.filter((line) => REMOVED_LINE.test(line)), ...lines.filter((line) => RELOADING_LINE.test(line)), UP_TO_DATE]);
  expect([counts.length > 0, counts.at(-1), counts]).toEqual([true, removed, [...counts].sort((a, b) => a - b)]);
  expect([percents.length > 0, percents.every((percent) => percent <= MAX_RELOADING_PERCENT), percents]).toEqual([true, true, [...percents].sort((a, b) => a - b)]);
  expect(shown.filter(({ line, rebuildCanBeChosen: canBeChosen }) => line?.startsWith('Rebuilding:') && canBeChosen !== false)).toEqual([]);
}

/** The number each recorded line of this pattern shows (a removed count, or a percent), in order. */
function shownNumbers(shown: ShownSection[], pattern: RegExp): number[] {
  return shown.flatMap(({ line }) => pattern.exec(line ?? '')?.[1] ?? []).map((count) => Number(count.replaceAll(',', '')));
}
