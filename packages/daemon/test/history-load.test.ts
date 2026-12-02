// F007 TSM001: the first-run history load. Linking the app to a bridge it has no watermark for sends the whole Messages
// history from ROWID 0, in order, in chunks, with the menu's progress, then keeps syncing live (TS001). The Mac is a
// fixture holding "the fixture history" (history-support's writeFixtureHistory, written before the app first links),
// the app's sync calls are read from the stand-in's record of each (sync-call-record's TSM004 setup), the menu's
// cloud-copy line is recorded at each change the core publishes, and the cloud copy is read as an administrator and
// compared with the cloud copy the fixture's rows should give (HistoryWriter). A load interrupted by a stop resumes on
// the next start after the last confirmed row (TS002), with the app stopped as history-support's stand-in has it. An
// app updated from F006 (its watermark file replaced by one F006 wrote) loads the history once, with a test reader on
// the cloud copy's chats checking that no chat's lastMessageAt moves back (TS003).
import { expect, test, vi } from 'vitest';
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import { clearClientRecords } from '../../function/test/support.js';
import { heldAfterConfirmedCalls, HistoryWriter, withChatsReader, writeFixtureHistory, type FixtureHistory } from './history-support.js';
import {
  caughtUp,
  clearCloudCopy,
  cloudCopy,
  cloudCopyLineShown,
  DEFAULT_SCHEDULE_SUBMENU,
  deleteFromCloudCopy,
  expectEachStoredOnceInOrder,
  HOUR_MS,
  LIST_WAIT_MS,
  menuIconShown,
  menuLinesShown,
  menuShown,
  MINUTE_MS,
  recordCloudCopyLines,
  remainingBudgetMs,
  SYNC_BUDGET_MS,
  syncedWithinBudget,
  THIS_MAC_ROW,
  waitForLinkedMenu,
  withCloudCopyReader,
  type CloudCopyReader,
  type WrittenMessage,
} from './support.js';
import {
  ANSWERED_STATUS,
  replaceWatermark,
  stopAndStart,
  tenSecondsAfterLinked,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
} from './sync-call-record.js';

// From the link, the menu shows the cloud copy up to date within this long.
const LOAD_BUDGET_MS = 60_000;
// A sync call's body is at most 1 MiB.
const MAX_CALL_BODY_BYTES = 1_048_576;
// Linking, the load's budget and the texts after it, with room to spare.
const TEST_TIMEOUT_MS = 120_000;
// How often the test checks for the bridge's answer to the app's first push call.
const FIRST_ANSWER_POLL_MS = 5;
const LOADING_LINE = /^Loading history… (\d+)%$/;
const UP_TO_DATE = 'Cloud copy up to date';
const MAX_LOADING_PERCENT = 99;
// The menu's prompt line while a rebuild is recommended (F007 overview "Menu").
const REBUILD_PROMPT = 'Messages on this Mac changed. Rebuild recommended.';
// The app is stopped after this many confirmed push calls (TS002).
const CONFIRMED_BEFORE_STOP = 3;
// From the start after the update, the menu shows the cloud copy up to date within this long (TS003).
const UPGRADE_BUDGET_MS = 30_000;
// The texts not in the cloud copy, a minute apart and the newest an hour before the test, then the texts synced live
// after them, a second apart up to now (TS003).
const EARLIER_TEXTS = 300;
const LIVE_TEXTS = 20;
const LIVE_TEXT_GAP_MS = 1_000;

/** What the test sets up before the app first links: the history as written, its writer, and the menu's recorded cloud-copy lines. */
type BeforeLink = { history: HistoryWriter; fixture: FixtureHistory; lines: (string | undefined)[]; linkedFromMs: number };
/** A history scenario's steps once the app is linked: the test reader, TSM004's recorded setup, and what was set up before the link. */
type LinkedWithHistory = (reader: CloudCopyReader, linked: RecordedLinkedApp, setup: BeforeLink) => Promise<void>;

test(
  "linking the app to a fresh bridge sends the whole Messages history in order, with the menu's progress, then keeps syncing live @TS001 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    // And the Mac's Messages database holds the fixture history.
    // And a test reader is watching the cloud copy.
    // When the owner links the app to the bridge.
    withFixtureHistoryLinked(async (reader, { jane, syncCalls, launched: { app } }, { history, fixture, lines, linkedFromMs }) => {
      // And "+15551234567" texts the owner "Written during the load" once the bridge has confirmed the app's first
      // push call (while the menu still shows the load).
      await vi.waitFor(() => expect(syncCalls.calls[0]?.status).toBe(ANSWERED_STATUS), { timeout: LOAD_BUDGET_MS, interval: FIRST_ANSWER_POLL_MS });
      expect(cloudCopyLineShown(app)).toMatch(LOADING_LINE);
      const duringLoad = history.text(jane, { text: 'Written during the load' });

      // Then within 60 seconds the menu shows "Cloud copy up to date".
      await vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS), interval: 50 });
      // And the cloud copy matches the Mac's Messages database, "Written during the load" included.
      const messages = await caughtUp(reader, [duringLoad], Date.now(), SYNC_BUDGET_MS);
      await history.expectCloudCopyMatches();
      // And the app made more than one push call, each carrying at most 200 items in at most 1 MiB, in rising ROWID
      // order, with no ROWID carried by two calls.
      expectChunkedInOrder(syncCalls.calls);
      // And at no point did the test reader see a message stored without every message of a lower ROWID.
      expectEachStoredOnceInOrder(reader, messages, history.texts);
      // And the test reader saw "Written during the load" stored after every message of the fixture history.
      expect(snapshotsWithoutHistory(reader, duringLoad.guid, fixture)).toEqual([]);
      // And the cloud-copy lines the menu showed were "Loading history… 0%", then "Loading history… <p>%" lines whose
      // percent never fell and was never above 99, then "Cloud copy up to date".
      expectLoadProgress(lines);

      // When the owner opens the menu-bar menu.
      // Then the menu reads, in order: Linked, Bridge: <the emulator's Hosting host>, a separator, "Cloud copy up to
      // date", "Rebuild Cloud Copy…", "Rebuild Schedule", a separator, Connected Apps, this Mac's row, a separator,
      // Quit (only the rebuild items, the row and Quit can be chosen).
      await waitForLinkedMenu(app, [[THIS_MAC_ROW, true]], LIST_WAIT_MS);
      // And "Rebuild Schedule" opens a submenu reading "Off", selected, then "Weekly" and "Monthly", each of which
      // can be chosen.
      expect(menuLinesShown(app).find(({ line }) => line === 'Rebuild Schedule')?.submenu).toEqual(DEFAULT_SCHEDULE_SUBMENU);
      // And the menu-bar tooltip reads "iMessage Fire Bridge: Linked" and the icon is the solid envelope.
      expect(menuShown(app).tooltip).toBe('iMessage Fire Bridge: Linked');
      expect(menuIconShown(app)).toBe('solid');

      // When "+15551234567" texts the owner "After the load".
      // Then within 5 seconds the cloud copy holds "After the load" exactly once.
      await expectTextStoredOnce(reader, history.text(jane, { text: 'After the load' }));
      // And the menu still shows "Cloud copy up to date" and no rebuild prompt.
      expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE);
      expect(menuLinesShown(app).map(({ line }) => line)).not.toContain(REBUILD_PROMPT);
    }),
);

test(
  'the owner quits during the history load, and on the next start it picks up after the last confirmed row with no gap and no duplicate @TS002 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  () =>
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    // And the Mac's Messages database holds the fixture history.
    // And a test reader is watching the cloud copy.
    // And the owner has linked the app to the bridge.
    withFixtureHistoryLinked(async (reader, { jane, syncCalls, launched, keychain, options }, { history, fixture, linkedFromMs }) => {
      // And the app is stopped after its 3rd confirmed push call, while the menu showed "Loading history… <p>%".
      const held = await heldAfterConfirmedCalls(syncCalls, CONFIRMED_BEFORE_STOP, remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS));
      const shownAtStop = loadingPercent(cloudCopyLineShown(launched.app));
      await stopAndStart(
        { launched, keychain, options },
        {
          // (The stand-in passes the app's calls on again once it is stopped.)
          whilePaused: () => Promise.resolve(syncCalls.answerWith(() => undefined)),
          // When the app's main process is started again.
          resumed: async (resumedAtMs, { app }) => {
            // Then the first cloud-copy line the menu shows is "Loading history… <q>%", with q at least p (the sync's
            // first view is published as it starts, before the start resolves, and no call has been answered yet).
            expect(loadingPercent(cloudCopyLineShown(app))).toBeGreaterThanOrEqual(shownAtStop);
            // And within 60 seconds the menu shows "Cloud copy up to date".
            await vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(resumedAtMs, LOAD_BUDGET_MS), interval: 50 });
            // And the app's first push call after the start carries, first, the lowest ROWID of a fixture message above
            // the highest ROWID the 3rd call carried.
            const pushCalls = syncCalls.calls.filter((call) => call !== held);
            expect(pushCalls.filter(({ atMs }) => atMs < resumedAtMs)).toHaveLength(CONFIRMED_BEFORE_STOP);
            const lastBeforeStop = Math.max(...(pushCalls[CONFIRMED_BEFORE_STOP - 1]?.rowids ?? []));
            const nextFixtureRowid = Math.min(...fixture.messages.map(({ rowid }) => rowid).filter((rowid) => rowid > lastBeforeStop));
            expect(pushCalls[CONFIRMED_BEFORE_STOP]?.rowids[0]).toBe(nextFixtureRowid);
            // And the cloud copy matches the Mac's Messages database.
            const messages = await caughtUp(reader, fixture.messages, Date.now(), SYNC_BUDGET_MS);
            await history.expectCloudCopyMatches();
            // And no ROWID was carried by two of the app's push calls, across the stop.
            const rowids = pushCalls.flatMap((call) => call.rowids);
            expect(rowids.length - new Set(rowids).size).toBe(0);
            // And at no point did the test reader see a message stored without every message of a lower ROWID.
            expectEachStoredOnceInOrder(reader, messages, history.texts);
            // And the menu shows no rebuild prompt.
            expect(menuLinesShown(app).map(({ line }) => line)).not.toContain(REBUILD_PROMPT);

            // When "+15551234567" texts the owner "After the resume".
            // Then within 5 seconds the cloud copy holds "After the resume" exactly once.
            await expectTextStoredOnce(reader, history.text(jane, { text: 'After the resume' }));
          },
        },
      );
    }),
);

test(
  "after updating, an app that already synced live under F006 loads the earlier history once, without moving a chat's last-message time back @TS003 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await clearClientRecords();
    // Given the bridge is running on the emulator suite behind its public address.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, launched, keychain, options }) => {
      // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" with 300 texts that are
      // not in the cloud copy (synced live once the app is linked, then deleted from the cloud copy as an
      // administrator).
      const history = new HistoryWriter(mac.messages);
      const firstSentAtMs = Date.now() - HOUR_MS - EARLIER_TEXTS * MINUTE_MS;
      const earlier = mac.messages.transaction(() =>
        Array.from({ length: EARLIER_TEXTS }, (_, index) => history.text(jane, { text: `Earlier text ${index + 1}`, sentAtMs: firstSentAtMs + index * MINUTE_MS })),
      );
      // And "+15551234567" then texted the owner 20 texts, which are in the cloud copy, the newest "Latest live text".
      const liveFromMs = Date.now() - LIVE_TEXTS * LIVE_TEXT_GAP_MS;
      const live = mac.messages.transaction(() =>
        Array.from({ length: LIVE_TEXTS }, (_, index) =>
          history.text(jane, { text: index === LIVE_TEXTS - 1 ? 'Latest live text' : `Live text ${index + 1}`, sentAtMs: liveFromMs + (index + 1) * LIVE_TEXT_GAP_MS }),
        ),
      );
      const latest = live.at(-1) as WrittenMessage;
      await syncedWithinBudget('messages', latest.guid, latest.writtenAtMs);
      await deleteFromCloudCopy('messages', ...earlier.map(({ guid }) => guid));
      // And the test records every field of those 20 messages and of the chat.
      const recorded = await cloudCopy('messages');
      expect([...recorded.keys()].sort()).toEqual(live.map(({ guid }) => guid).sort());
      expect((await cloudCopy('chats')).get(jane.guid)?.['lastMessageAt']).toEqual(new Date(latest.sentAtMs));

      // And a test reader is watching the cloud copy's chats.
      await withChatsReader(async (chatsSeen) => {
        let lines: (string | undefined)[] = [];
        // And the app's main process is stopped.
        await stopAndStart(
          { launched, keychain, options },
          {
            // And the app's watermark file is replaced by a watermark file from F006 whose rowid is that of "Latest live
            // text" (the newest row, which the app has synced).
            whilePaused: () => Promise.resolve(expect(replaceWatermark(options, 'from F006')).toBe(latest.rowid)),
            beforeStart: ({ app }) => (lines = recordCloudCopyLines(app)),
            // When the app's main process is started again.
            resumed: async (resumedAtMs, restarted) => {
              // Then the cloud-copy lines the menu shows include "Loading history… <p>%".
              // And within 30 seconds the menu shows "Cloud copy up to date".
              await vi.waitFor(() => expect(cloudCopyLineShown(restarted.app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(resumedAtMs, UPGRADE_BUDGET_MS), interval: 50 });
              expect(lines.filter((line) => LOADING_LINE.test(line ?? ''))).not.toEqual([]);
              // And the cloud copy holds the 300 earlier texts, each exactly once under its Messages ID, and holds
              // exactly 320 messages (each with the fields its row gives, and the chat with its own).
              const messages = await cloudCopy('messages');
              expect([...messages.keys()].sort()).toEqual([...earlier, ...live].map(({ guid }) => guid).sort());
              await history.expectCloudCopyMatches();
              // And the 20 messages have every field as recorded, updatedAt included.
              expect(new Map(live.map(({ guid }) => [guid, messages.get(guid)]))).toEqual(recorded);
              // And the chat's lastMessageAt is "Latest live text"'s sent time, and the test reader never saw it
              // earlier than that.
              expect((await cloudCopy('chats')).get(jane.guid)?.['lastMessageAt']).toEqual(new Date(latest.sentAtMs));
              expect(chatsSeen.get(jane.guid)?.filter((at) => at === null || at < latest.sentAtMs)).toEqual([]);
              // And the menu shows no rebuild prompt.
              expect(menuLinesShown(restarted.app).map(({ line }) => line)).not.toContain(REBUILD_PROMPT);

              // When the app is restarted.
              await afterQuietRestart({ launched: restarted, keychain, options }, syncCalls, async () => {
                // When "+15551234567" texts the owner "After the update".
                // Then within 5 seconds the cloud copy holds "After the update", and the cloud copy holds exactly 321
                // messages.
                const after = history.text(jane, { text: 'After the update' });
                await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
                expect((await cloudCopy('messages')).size).toBe(EARLIER_TEXTS + LIVE_TEXTS + 1);
              });
            },
          },
        );
      });
    });
  },
);

/**
 * The app is restarted: 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the
 * restart are only "Cloud copy up to date", and the app has made no push call since the restart; then the next steps
 * run while the restarted app runs.
 */
async function afterQuietRestart(restart: Parameters<typeof stopAndStart>[0], syncCalls: RecordedLinkedApp['syncCalls'], next: () => Promise<void>): Promise<void> {
  let lines: (string | undefined)[] = [];
  await stopAndStart(restart, {
    whilePaused: () => Promise.resolve(),
    beforeStart: ({ app }) => (lines = recordCloudCopyLines(app)),
    resumed: async (restartedAtMs, restarted) => {
      await tenSecondsAfterLinked(restarted);
      expect(lines).toEqual([UP_TO_DATE]);
      expect(syncCalls.calls.filter(({ atMs }) => atMs >= restartedAtMs)).toEqual([]);
      await next();
    },
  });
}

/**
 * Runs a history scenario's steps with an empty cloud copy (and no connected app but this Mac, for the menu's rows), a
 * test reader watching it, the Mac's Messages database holding the fixture history (written before the app first
 * links, with the menu's cloud-copy lines recorded from then) and the app linked to the bridge as TSM004 records it.
 */
async function withFixtureHistoryLinked(steps: LinkedWithHistory): Promise<void> {
  await clearCloudCopy();
  await clearClientRecords();
  await withCloudCopyReader(async (reader) => {
    let setup: BeforeLink | undefined;
    await withRecordedLinkedApp(
      (linked) => steps(reader, linked, setup as BeforeLink),
      {},
      {},
      (mac, jane, { app }) => {
        const history = new HistoryWriter(mac.messages);
        const fixture = writeFixtureHistory(history, mac.messages, jane);
        setup = { history, fixture, lines: recordCloudCopyLines(app), linkedFromMs: Date.now() };
      },
    );
  });
}

// This text, just written, is in the cloud copy within 5 seconds, and the test reader saw it stored exactly once.
async function expectTextStoredOnce(reader: CloudCopyReader, text: WrittenMessage): Promise<void> {
  await caughtUp(reader, [text], text.writtenAtMs, SYNC_BUDGET_MS);
  expect(reader.added.get(text.guid)).toBe(1);
  expect([...(await cloudCopy('messages')).keys()]).toContain(text.guid);
}

// The percent of this "Loading history… <p>%" line (NaN for any other line, or none).
function loadingPercent(line: string | undefined): number {
  return Number(LOADING_LINE.exec(line ?? '')?.[1] ?? Number.NaN);
}

/**
 * The app's push calls: more than one, each within the item and body limits, and the ROWIDs they carried rising across
 * them, none carried twice.
 */
function expectChunkedInOrder(calls: SyncCall[]): void {
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.filter((call) => itemsCarried(call) > MAX_MESSAGES_PER_CALL || call.bytes > MAX_CALL_BODY_BYTES)).toEqual([]);
  const rowids = calls.flatMap((call) => call.rowids);
  expect(rowids).toEqual([...rowids].sort((a, b) => a - b));
  expect(new Set(rowids).size).toBe(rowids.length);
}

// The items a sync call's body carries: its messages, updates and reactions together.
function itemsCarried({ body }: SyncCall): number {
  const input = JSON.parse(body) as { messages?: unknown[]; updates?: unknown[]; reactions?: unknown[] };
  return (input.messages?.length ?? 0) + (input.updates?.length ?? 0) + (input.reactions?.length ?? 0);
}

// The index of every snapshot the reader got that held this message while some message of the history was missing.
function snapshotsWithoutHistory(reader: CloudCopyReader, guid: string, { messages }: FixtureHistory): number[] {
  return reader.snapshots.flatMap((present, index) => (present.has(guid) && messages.some((message) => !present.has(message.guid)) ? [index] : []));
}

/**
 * The recorded cloud-copy lines: "Loading history… 0%", then loading lines whose percent never falls or passes 99 (at
 * least one above 0), then up to date, with no line published twice in a row (only a change is published).
 */
function expectLoadProgress(lines: (string | undefined)[]): void {
  expect(lines[0]).toBe('Loading history… 0%');
  expect(lines.at(-1)).toBe(UP_TO_DATE);
  expect(lines.filter((line, index) => index > 0 && line === lines[index - 1])).toEqual([]);
  const percents = lines.slice(0, -1).map(loadingPercent);
  expect(percents.filter((percent) => !(percent >= 0 && percent <= MAX_LOADING_PERCENT))).toEqual([]);
  expect(percents).toEqual([...percents].sort((a, b) => a - b));
  expect(percents.some((percent) => percent > 0)).toBe(true);
}
