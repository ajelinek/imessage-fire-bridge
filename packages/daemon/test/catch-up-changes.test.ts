// F006 TSM004, catching up on changes after a pause: edits, delivered and read times (one stamped before the change
// cursor), a tapback and a new text that was edited and read, all made while the app's main process is stopped or the
// Mac sleeps, reach their stored messages once the app is started again or the Mac wakes, within the catch-up budget,
// with no new documents but the new text, which is stored once with its current state (TS007). The Mac is a fixture
// (sync-call-record's TSM004 setup, with the safety poll lengthened beyond the scenario); the pauses are F005's
// (sync-call-record's stopAndStart and sleepAndWake, the Mac's sleep and wake a stand-in for the system's power
// notices); the cloud copy is read as an administrator.
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import {
  caughtUp,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  HOUR_MS,
  JANE,
  remainingBudgetMs,
  storedWithText,
  syncedWithinBudget,
  updatedAtMs,
  withCloudCopyReader,
  type SyncedDocument,
  type WrittenMessage,
} from './support.js';
import { sleepAndWake, stopAndStart, withRecordedLinkedApp } from './sync-call-record.js';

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

/** A stored message's expected fields after the catch-up, and its document from before the pause (none for a new one). */
type Expected = { message: WrittenMessage; fields: SyncedDocument; before?: SyncedDocument };

// @TS007's Examples: the pause and resume of F005's @TS006.
const PAUSES = [
  { pause: "the app's main process is stopped", resume: "the app's main process is started again", run: stopAndStart },
  { pause: 'the Mac sleeps', resume: 'the Mac wakes', run: sleepAndWake },
];

/**
 * The cloud copy's messages once each expected one holds its expected fields and (for one stored before the pause) an
 * updatedAt newer than it had then, failing if that is not within the catch-up budget of `sinceMs`.
 */
function caughtUpWith(expected: Expected[], sinceMs: number): Promise<Map<string, SyncedDocument>> {
  return vi.waitFor(
    async () => {
      const messages = await cloudCopy('messages');
      for (const { message, fields, before } of expected) {
        const stored = messages.get(message.guid);
        expect(stored).toMatchObject(fields);
        if (before !== undefined) expect(updatedAtMs(stored as SyncedDocument)).toBeGreaterThan(updatedAtMs(before));
      }
      return messages;
    },
    { timeout: remainingBudgetMs(sinceMs, CATCH_UP_BUDGET_MS), interval: CLOUD_COPY_POLL_MS },
  );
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
