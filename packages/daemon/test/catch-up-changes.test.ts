// F006 TSM004, catching up on changes after a pause: edits, delivered and read times (one stamped before the change
// cursor), a tapback and a new text that was edited and read, all made while the app's main process is stopped or the
// Mac sleeps, reach their stored messages once the app is started again or the Mac wakes, within the catch-up budget,
// with no new documents but the new text, which is stored once with its current state (TS007); and on a first start
// with no saved change cursor, the changes of the 24 hours before chat.db's newest change reach their stored messages,
// and nothing older is resent (TS016); and when sync calls fail partway through a catch-up of read times, every read
// time (one stamped below the change cursor meanwhile) arrives once the bridge answers again, with or without a restart,
// and none is written twice (TS017); and an edit, delivered and read times and a tapback made while the bridge stops
// answering or the Mac has no network all reach their stored messages once it recovers, within the outage budget, with
// nothing changed meanwhile (TS018: F003's stand-ins covering every call, as in F005's TS012). The Mac is a fixture
// (sync-call-record's TSM004 setup, with the safety poll lengthened beyond the scenario, whose record of the app's sync
// calls answers them as a step scripts); the pauses are F005's
// (sync-call-record's stopAndStart and sleepAndWake, the Mac's sleep and wake a stand-in for the system's power
// notices); the cloud copy is read as an administrator.
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import {
  caughtUp,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  DAY_MS,
  HOUR_MS,
  JANE,
  menuShown,
  remainingBudgetMs,
  SERVER_ERROR_STATUS,
  storedMatching,
  storedWithText,
  syncedWithinBudget,
  withCloudCopyReader,
  type LaunchedApp,
  type SwitchableBridge,
  type SyncedDocument,
  type WrittenMessage,
} from './support.js';
import { replaceWatermark, sleepAndWake, stopAndStart, withRecordedLinkedApp, type SyncCall, type WatermarkReplacement } from './sync-call-record.js';

// From the resume, every change made meanwhile is in the cloud copy within this long.
const CATCH_UP_BUDGET_MS = 15_000;
// How long the test lets the paused app sit with the changes: longer than the watch's debounce and a sync call.
const PAUSED_CHECK_MS = 2_000;
// Linking, the four messages before the pause, the pause, the catch-up budget and the text after it, with room to spare.
const TEST_TIMEOUT_MS = 60_000;
// "Older note" was sent this long before the scenario, and its read is stamped this long before the edit of "Plans for
// Saturday" (before the change cursor that edit leaves).
const OLDER_NOTE_AGE_MS = 3 * HOUR_MS;
const STAMPED_READ_BEFORE_EDIT_MS = 2 * HOUR_MS;
// From a first start, the changes of the 24 hours before chat.db's newest change are in the cloud copy within this long.
const FIRST_START_BUDGET_MS = 10_000;
// "Stale note" and "Recent note" were sent this long before the scenario, and their reads are stamped this long before
// "Latest"'s delivered time (chat.db's newest change): "Recent note"'s within the 24 hours before it, "Stale note"'s not.
const STALE_NOTE_AGE_MS = 3 * DAY_MS;
const RECENT_NOTE_AGE_MS = 4 * HOUR_MS;
const RECENT_READ_BEFORE_LATEST_MS = 2 * HOUR_MS;
const STALE_READ_BEFORE_LATEST_MS = 30 * HOUR_MS;
// The texts read while the app is stopped: more than one sync call carries (MAX_MESSAGES_PER_CALL), sent this long
// before the scenario and read a second apart, each with these words so the test can search the app's log for them.
const READ_COUNT = 250;
const READ_TEXTS_AGE_MS = 2 * HOUR_MS;
const READ_GAP_MS = 1_000;
const READ_PREFIX = 'Read later';
// "Older note"'s read is stamped this long before the first of the 250 read times (below the change cursor).
const OLDER_READ_BEFORE_FIRST_MS = HOUR_MS;
// Before the stop, every text is in the cloud copy within this long of being written.
const BACKLOG_BUDGET_MS = 10_000;
// From the start, the first sync call (answered) and the next (failed) are made, and the first's texts stored, within
// this long.
const FIRST_CALL_BUDGET_MS = 10_000;
// From the recovery, every read time is in the cloud copy within this long.
const RECOVERY_BUDGET_MS = 30_000;
const ANSWERED_STATUS = 200;
// Linking, the backlog, the restart, the failed calls, the recovery (with its restart) and the text after it, with room
// to spare.
const FAILURES_TEST_TIMEOUT_MS = 90_000;
// During an outage, how long the test waits before checking nothing changed in the cloud copy.
const OUTAGE_CHECK_MS = 5_000;

/** A stored message's expected fields after the catch-up, and its document from before the pause (none for a new one). */
type Expected = { message: WrittenMessage; fields: SyncedDocument; before?: SyncedDocument };

// @TS007's Examples: the pause and resume of F005's @TS006.
const PAUSES = [
  { pause: "the app's main process is stopped", resume: "the app's main process is started again", run: stopAndStart },
  { pause: 'the Mac sleeps', resume: 'the Mac wakes', run: sleepAndWake },
];

// @TS016's Examples: what the app's watermark file is replaced by.
const FIRST_START_FILES: { file: string; by: WatermarkReplacement }[] = [
  { file: 'a watermark file from F005, holding a rowid and no change cursor', by: 'from F005' },
  { file: 'no watermark file', by: 'none' },
];

// @TS017's Examples: how sync recovers, with the app's main process stopped and started again around it or not.
const RECOVERIES = [
  { recovery: "the bridge answers the app's sync calls again", restart: false },
  { recovery: "the app's main process is stopped, the bridge answers the app's sync calls again, and the app's main process is started again", restart: true },
];

// @TS018's Examples: F003's stand-ins, covering every call, and their recovery (as in F005's @TS012).
const OUTAGES = [
  {
    outage: 'the bridge stops answering',
    recovery: 'the bridge answers again',
    fail: (bridge: SwitchableBridge) => bridge.stopAnswering(),
    recover: (bridge: SwitchableBridge) => bridge.answerAgain(),
  },
  {
    outage: 'the Mac has no network',
    recovery: 'the network returns',
    fail: (bridge: SwitchableBridge) => bridge.dropNetwork(),
    recover: (bridge: SwitchableBridge) => bridge.restoreNetwork(),
  },
];

/** A text with the read time it has in the cloud copy (epoch ms; null for none). */
type ExpectedRead = [WrittenMessage, number | null];

/**
 * The cloud copy's messages once each of these texts is there with readAt its expected read time (null for none), to
 * the millisecond, failing if that is not within `budgetMs` of `sinceMs`.
 */
function storedWithReadTimes(expected: ExpectedRead[], sinceMs: number, budgetMs: number): Promise<Map<string, SyncedDocument>> {
  return vi.waitFor(
    async () => {
      const messages = await cloudCopy('messages');
      expect(expected.map(([{ guid }]) => messages.get(guid)?.['readAt'])).toEqual(expected.map(([, atMs]) => (atMs === null ? null : new Date(atMs))));
      return messages;
    },
    { timeout: remainingBudgetMs(sinceMs, budgetMs), interval: CLOUD_COPY_POLL_MS },
  );
}

// The Messages IDs a sync call's updates carried, in order (a change scan sends its rows as updates, by Messages ID).
function updatedGuids({ body }: SyncCall): string[] {
  return ((JSON.parse(body) as { updates?: { messageGuid: string }[] }).updates ?? []).map(({ messageGuid }) => messageGuid);
}

/**
 * The cloud copy's messages once each expected one holds its expected fields and (for one stored before the pause) an
 * updatedAt newer than it had then, failing if that is not within the catch-up budget of `sinceMs`.
 */
async function caughtUpWith(expected: Expected[], sinceMs: number): Promise<Map<string, SyncedDocument>> {
  for (const { message, fields, before } of expected) await storedMatching(message.guid, fields, sinceMs, { before, budgetMs: CATCH_UP_BUDGET_MS });
  return cloudCopy('messages');
}

test.each(PAUSES)(
  'edits, tapbacks and receipts that pile up while $pause all reach their stored messages once $resume, with no new message documents but the new texts @TS007 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ run }) => {
    const power = new EventEmitter();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(
      async ({ mac, jane, launched, keychain, options }) => {
        // And "+15551234567" texted the owner "Older note", sent 3 hours ago, which is in the cloud copy with readAt null.
        const older = mac.messages.write(jane, { text: 'Older note', sentAtMs: Date.now() - OLDER_NOTE_AGE_MS });
        const { document: olderStored } = await syncedWithinBudget('messages', older.guid, older.writtenAtMs);
        expect(olderStored['readAt']).toBeNull();
        // And the owner sent "Plans for Saturday" from the owner's iPhone, which is in the cloud copy.
        const plans = mac.messages.write(jane, { text: 'Plans for Saturday', fromMe: true });
        await syncedWithinBudget('messages', plans.guid, plans.writtenAtMs);
        // And "+15551234567" texted the owner "Before the pause", which is in the cloud copy.
        const before = mac.messages.write(jane, { text: 'Before the pause' });
        const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
        // And the owner edited "Plans for Saturday" to "Plans for Sunday", which is in the cloud copy with that text.
        const plansEditedAtMs = mac.messages.edit(plans, { text: 'Plans for Sunday' });
        const plansStored = await storedWithText(plans.guid, 'Plans for Sunday', plansEditedAtMs);

        const times = { beforeEditedAtMs: 0, deliveredAtMs: 0, readAtMs: 0, olderReadAtMs: 0, loveAtMs: 0, newEditedAtMs: 0, newReadAtMs: 0 };
        let added: WrittenMessage | undefined;
        await withCloudCopyReader(async (reader) => {
          // When <pause>.
          await run(
            { launched, keychain, options, power },
            {
              // And these happen in order.
              whilePaused: async () => {
                const { messages } = mac;
                times.beforeEditedAtMs = messages.edit(before, { text: 'Before the pause, edited' });
                times.deliveredAtMs = messages.markReceipt(plans, 'delivered');
                times.readAtMs = messages.markReceipt(plans, 'read');
                times.olderReadAtMs = messages.markReceipt(older, 'read', plansEditedAtMs - STAMPED_READ_BEFORE_EDIT_MS);
                times.loveAtMs = messages.tapback(jane, JANE, plans, { quoting: 'Plans for Sunday' }).sentAtMs;
                added = messages.write(jane, { text: 'New while paused' });
                times.newEditedAtMs = messages.edit(added, { text: 'New while paused, edited' });
                times.newReadAtMs = messages.markReceipt(added, 'read');
                // (The changes wait while the app is paused.)
                await delay(PAUSED_CHECK_MS);
                expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([older.guid, plans.guid, before.guid].sort());
              },
              // And <resume>.
              resumed: async (resumedAtMs) => {
                const newWhilePaused = added as WrittenMessage;
                // Then within 15 seconds the cloud copy holds each message with the table's text and changes.
                const messages = await caughtUpWith(
                  [
                    { message: before, before: beforeStored, fields: { text: 'Before the pause, edited', editedAt: new Date(times.beforeEditedAtMs) } },
                    {
                      message: plans,
                      before: plansStored,
                      fields: { text: 'Plans for Sunday', editedAt: new Date(plansEditedAtMs), deliveredAt: new Date(times.deliveredAtMs), readAt: new Date(times.readAtMs) },
                    },
                    { message: older, before: olderStored, fields: { text: 'Older note', readAt: new Date(times.olderReadAtMs) } },
                    {
                      message: newWhilePaused,
                      fields: { text: 'New while paused, edited', editedAt: new Date(times.newEditedAtMs), readAt: new Date(times.newReadAtMs) },
                    },
                  ],
                  resumedAtMs,
                );
                // ("Plans for Saturday"'s reactions are exactly the love.)
                expect(messages.get(plans.guid)?.['reactions']).toEqual([{ from: JANE, type: 'love', at: new Date(times.loveAtMs) }]);
                // ("New while paused" is stored once under its Messages ID, once the listener has seen it.)
                await caughtUp(reader, [newWhilePaused], resumedAtMs, CATCH_UP_BUDGET_MS);
                expect(reader.added.get(newWhilePaused.guid)).toBe(1);
                // And the cloud copy holds exactly 4 messages, and none of them is the tapback.
                expect([...messages.keys()].sort()).toEqual([older.guid, plans.guid, before.guid, newWhilePaused.guid].sort());

                // When "+15551234567" texts the owner "After the pause".
                const after = mac.messages.write(jane, { text: 'After the pause' });
                // Then within 5 seconds the cloud copy holds "After the pause", and the cloud copy holds exactly 5
                // messages.
                await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
                expect((await cloudCopy('messages')).size).toBe(5);
              },
            },
          );
        });
      },
      { power },
    );
  },
);

test.each(FIRST_START_FILES)(
  "on the first start with $file, the changes of the 24 hours before chat.db's newest change reach their stored messages, and nothing older is resent @TS016 @edgePath",
  { timeout: TEST_TIMEOUT_MS },
  async ({ by }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched, keychain, options }) => {
      // And "+15551234567" texted the owner "Stale note", sent 3 days ago, which is in the cloud copy with readAt null.
      const stale = mac.messages.write(jane, { text: 'Stale note', sentAtMs: Date.now() - STALE_NOTE_AGE_MS });
      const { document: staleStored } = await syncedWithinBudget('messages', stale.guid, stale.writtenAtMs);
      expect(staleStored['readAt']).toBeNull();
      // And "+15551234567" texted the owner "Recent note", sent 4 hours ago, which is in the cloud copy with readAt null.
      const recent = mac.messages.write(jane, { text: 'Recent note', sentAtMs: Date.now() - RECENT_NOTE_AGE_MS });
      const { document: recentStored } = await syncedWithinBudget('messages', recent.guid, recent.writtenAtMs);
      expect(recentStored['readAt']).toBeNull();
      // And the owner sent "Latest" from the Mac, which is in the cloud copy with deliveredAt null.
      const latest = mac.messages.write(jane, { text: 'Latest', fromMe: true });
      const { document: latestStored } = await syncedWithinBudget('messages', latest.guid, latest.writtenAtMs);
      expect(latestStored['deliveredAt']).toBeNull();
      // And the test records every field of "Stale note".
      const recorded = (await cloudCopy('messages')).get(stale.guid);

      const times = { deliveredAtMs: 0, recentReadAtMs: 0 };
      // And the app's main process is stopped.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: async () => {
            // And the app's watermark file is replaced by <file>.
            replaceWatermark(options, by);
            // And Messages records "Latest" delivered, which is now chat.db's newest change time.
            times.deliveredAtMs = mac.messages.markReceipt(latest, 'delivered');
            // And Messages records "Recent note" read by the owner, with a read time stamped 2 hours before "Latest"'s
            // delivered time.
            times.recentReadAtMs = mac.messages.markReceipt(recent, 'read', times.deliveredAtMs - RECENT_READ_BEFORE_LATEST_MS);
            // And Messages records "Stale note" read by the owner, with a read time stamped 30 hours before "Latest"'s
            // delivered time.
            mac.messages.markReceipt(stale, 'read', times.deliveredAtMs - STALE_READ_BEFORE_LATEST_MS);
          },
          // When the app's main process is started again.
          resumed: async (resumedAtMs) => {
            const wait = { budgetMs: FIRST_START_BUDGET_MS };
            // Then within 10 seconds "Latest" in the cloud copy has deliveredAt the row's delivered time and a new
            // updatedAt.
            await storedMatching(latest.guid, { deliveredAt: new Date(times.deliveredAtMs) }, resumedAtMs, { ...wait, before: latestStored });
            // And "Recent note" has readAt the stamped read time and a new updatedAt.
            const recentRead = await storedMatching(recent.guid, { readAt: new Date(times.recentReadAtMs) }, resumedAtMs, { ...wait, before: recentStored });
            const messages = await cloudCopy('messages');
            // And "Stale note" has every field as recorded, updatedAt included, so its readAt is still null.
            expect(messages.get(stale.guid)).toEqual(recorded);
            // And the cloud copy holds exactly 3 messages.
            expect([...messages.keys()].sort()).toEqual([stale.guid, recent.guid, latest.guid].sort());

            // When "+15551234567" edits "Recent note" to "Recent note, edited".
            const editedAtMs = mac.messages.edit(recent, { text: 'Recent note, edited' });
            // Then within 5 seconds "Recent note" has text "Recent note, edited", editedAt the row's edit time and a new
            // updatedAt.
            await storedMatching(recent.guid, { text: 'Recent note, edited', editedAt: new Date(editedAtMs) }, editedAtMs, { before: recentRead });
          },
        },
      );
    });
  },
);

test.each(RECOVERIES)(
  'when sync calls fail partway through a catch-up of read times, every read time arrives after $recovery, and none is lost or written twice @TS017 @errorPath',
  { timeout: FAILURES_TEST_TIMEOUT_MS },
  async ({ restart }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, launched, keychain, options }) => {
      // And "+15551234567" texted the owner "Older note", which is in the cloud copy with readAt null.
      const older = mac.messages.write(jane, { text: 'Older note', sentAtMs: Date.now() - OLDER_NOTE_AGE_MS });
      await storedWithReadTimes([[older, null]], older.writtenAtMs, BACKLOG_BUDGET_MS);
      // And "+15551234567" texted the owner 250 texts, which are all in the cloud copy with readAt null.
      const sentFromMs = Date.now() - READ_TEXTS_AGE_MS;
      const texts = Array.from({ length: READ_COUNT }, (_, index) =>
        mac.messages.write(jane, { text: `${READ_PREFIX} ${index + 1}`, sentAtMs: sentFromMs + index * READ_GAP_MS }),
      );
      await storedWithReadTimes(
        texts.map((text) => [text, null]),
        Date.now(),
        BACKLOG_BUDGET_MS,
      );

      const readAtMs: number[] = [];
      // The app's sync calls from the start (once the bridge's answers are scripted).
      let callsFrom = 0;
      const calls = (): SyncCall[] => syncCalls.calls.slice(callsFrom);
      // The cloud copy once every read time (and "Older note"'s, stamped at this time) is there, and a new text after it.
      async function recovered(sinceMs: number, olderReadAtMs: number, firstStored: Map<string, SyncedDocument>, firstTexts: WrittenMessage[]): Promise<void> {
        // Then within 30 seconds every one of the 250 texts has readAt its row's read time, to the millisecond.
        // And "Older note" has readAt its row's stamped read time, to the millisecond.
        const messages = await storedWithReadTimes(
          [...texts.map((text, index): ExpectedRead => [text, readAtMs[index] ?? null]), [older, olderReadAtMs]],
          sinceMs,
          RECOVERY_BUDGET_MS,
        );
        // And the texts the first sync call carried still have the updatedAt they got from that call.
        expect(firstTexts.map(({ guid }) => messages.get(guid)?.['updatedAt'])).toEqual(firstTexts.map(({ guid }) => firstStored.get(guid)?.['updatedAt']));
        // And the cloud copy holds exactly 251 messages.
        expect([...messages.keys()].sort()).toEqual([older, ...texts].map(({ guid }) => guid).sort());

        // When "+15551234567" texts the owner "After the errors".
        const after = mac.messages.write(jane, { text: 'After the errors' });
        // Then within 5 seconds the cloud copy holds "After the errors", and the cloud copy holds exactly 252 messages.
        await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
        expect((await cloudCopy('messages')).size).toBe(READ_COUNT + 2);
      }

      // And the app's main process is stopped.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: async () => {
            // And Messages records each of the 250 texts read by the owner, in the order they were written, each read
            // time a second after the one before, the last at the current time.
            const lastReadAtMs = Date.now();
            texts.forEach((text, index) => readAtMs.push(mac.messages.markReceipt(text, 'read', lastReadAtMs - (READ_COUNT - 1 - index) * READ_GAP_MS)));
            // And the bridge will answer the app's first sync call and then answer its sync calls with a server error.
            callsFrom = syncCalls.calls.length;
            syncCalls.answerWith((index) => (index === 0 ? undefined : SERVER_ERROR_STATUS));
          },
          // When the app's main process is started again.
          resumed: async (resumedAtMs, restarted) => {
            const { app, logs } = restarted as LaunchedApp;
            // Then within 10 seconds the texts the first sync call carried, the earliest-read ones, have readAt their
            // rows' read times, and every other text still has readAt null.
            const first = await vi.waitFor(
              () => {
                expect(calls().slice(0, 2).map(({ status }) => status)).toEqual([ANSWERED_STATUS, SERVER_ERROR_STATUS]);
                return updatedGuids(calls()[0] as SyncCall);
              },
              { timeout: FIRST_CALL_BUDGET_MS },
            );
            const firstTexts = texts.slice(0, first.length);
            expect(first).toEqual(firstTexts.map(({ guid }) => guid));
            expect(firstTexts.length).toBeGreaterThan(0);
            expect(firstTexts.length).toBeLessThan(READ_COUNT);
            const firstStored = await storedWithReadTimes(
              [...texts.map((text, index): ExpectedRead => [text, index < firstTexts.length ? (readAtMs[index] ?? null) : null]), [older, null]],
              resumedAtMs,
              FIRST_CALL_BUDGET_MS,
            );
            // And each of the app's sync calls after the first started with the earliest-read text not yet in the
            // cloud copy.
            const unstored = texts.slice(firstTexts.length);
            const failed = calls().slice(1);
            expect(failed.map((call) => updatedGuids(call)[0])).toEqual(failed.map(() => unstored[0]?.guid));
            // And the app's log records each failed call with the server error, and holds no text.
            const range = `rows ${unstored[0]?.rowid}-${unstored.at(-1)?.rowid}`;
            await vi.waitFor(() => {
              const answered = calls().slice(1).filter(({ status }) => status !== undefined);
              expect(logs.filter((line) => line.includes(range) && line.includes('failed') && line.includes(String(SERVER_ERROR_STATUS)))).toHaveLength(answered.length);
            });
            expect(logs.filter((line) => line.includes(READ_PREFIX) || line.includes('Older note'))).toEqual([]);
            // And the menu still shows "Linked".
            expect(menuShown(app).lines[0]).toBe('Linked');
            // And Messages records "Older note" read by the owner, with a read time stamped 1 hour before the first of
            // the 250 read times, after the first call has gone through.
            const olderReadAtMs = mac.messages.markReceipt(older, 'read', (readAtMs[0] ?? 0) - OLDER_READ_BEFORE_FIRST_MS);

            const answerAgain = (): void => syncCalls.answerWith(() => undefined);
            // When <recovery>.
            if (!restart) {
              answerAgain();
              await recovered(Date.now(), olderReadAtMs, firstStored, firstTexts);
              return;
            }
            await stopAndStart(
              { launched: restarted as LaunchedApp, keychain, options },
              { whilePaused: async () => answerAgain(), resumed: (recoveredAtMs) => recovered(recoveredAtMs, olderReadAtMs, firstStored, firstTexts) },
            );
          },
        },
      );
    });
  },
);

test.each(OUTAGES)(
  'an edit, receipts and a tapback made while $outage all reach their stored messages once $recovery @TS018 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ fail, recover }) => {
    // Given the bridge is running on the emulator suite behind its public address (through the test's stand-in).
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, bridge }) => {
      // And "+15551234567" texted the owner "Before the outage", which is in the cloud copy.
      const before = mac.messages.write(jane, { text: 'Before the outage' });
      const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      // And the owner sent "Plans for Saturday" from the Mac, which is in the cloud copy with deliveredAt null, readAt
      // null and no reactions.
      const plans = mac.messages.write(jane, { text: 'Plans for Saturday', fromMe: true });
      const { document: plansStored } = await syncedWithinBudget('messages', plans.guid, plans.writtenAtMs);
      expect(plansStored).toMatchObject({ deliveredAt: null, readAt: null });
      expect(plansStored['reactions'] ?? []).toEqual([]);
      // And the test records every field of both messages.
      const recorded = await cloudCopy('messages');

      // When <outage>.
      fail(bridge);
      // And "+15551234567" edits "Before the outage" to "Before the outage, edited".
      const editedAtMs = mac.messages.edit(before, { text: 'Before the outage, edited' });
      // And Messages records "Plans for Saturday" delivered and read.
      const deliveredAtMs = mac.messages.markReceipt(plans, 'delivered');
      const readAtMs = mac.messages.markReceipt(plans, 'read');
      // And "+15551234567" loves "Plans for Saturday" with a tapback.
      const love = mac.messages.tapback(jane, JANE, plans, { quoting: 'Plans for Saturday' });
      // Then after 5 seconds both messages still have every field as recorded.
      await delay(OUTAGE_CHECK_MS);
      expect(await cloudCopy('messages')).toEqual(recorded);

      // When <recovery>.
      const recoveredAtMs = Date.now();
      recover(bridge);
      const wait = { budgetMs: RECOVERY_BUDGET_MS };
      // Then within 30 seconds "Before the outage" in the cloud copy has text "Before the outage, edited", editedAt the
      // row's edit time and a new updatedAt.
      const edited = { text: 'Before the outage, edited', editedAt: new Date(editedAtMs) };
      await storedMatching(before.guid, edited, recoveredAtMs, { ...wait, before: beforeStored });
      // And "Plans for Saturday" has deliveredAt and readAt the row's times, reactions exactly the love from
      // "+15551234567", and a new updatedAt (toMatchObject holds an array to exactly its entries).
      const loved = { from: JANE, type: 'love', at: new Date(love.sentAtMs) };
      const receipts = { deliveredAt: new Date(deliveredAtMs), readAt: new Date(readAtMs) };
      await storedMatching(plans.guid, { ...receipts, reactions: [loved] }, recoveredAtMs, { ...wait, before: plansStored });
      // And the cloud copy holds exactly 2 messages, and none of them is the tapback.
      expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([before.guid, plans.guid].sort());

      // When "+15551234567" texts the owner "After the outage".
      const after = mac.messages.write(jane, { text: 'After the outage' });
      // Then within 5 seconds the cloud copy holds "After the outage", and the cloud copy holds exactly 3 messages.
      await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
      expect((await cloudCopy('messages')).size).toBe(3);
    });
  },
);
