// F006 TSM005, inline replies name the message they answer: the owner's inline reply on the iPhone is stored with
// replyToGuid the answered message's Messages ID (thread_originator_guid), while a plain text after it, linked by
// Messages only to the chat's previous message (reply_to_guid), is stored with replyToGuid null, and the older messages
// are left as they were (TS008). The Mac is a fixture (sync-call-record's TSM004 setup); the cloud copy is read as an
// administrator.
import { expect, test } from 'vitest';
import { writeLinked } from './change-support.js';
import {
  caughtUp,
  expectEachStoredOnceInOrder,
  expectStillStoredOnce,
  SYNC_BUDGET_MS,
  syncedWithinBudget,
  withCloudCopyReader,
} from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the two earlier texts and the two new ones within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;

test(
  'an inline reply is stored with the message it answers, while a plain text after it, linked only to the previous message, names none @TS008 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And "+15551234567" texted the owner "Trailhead at 8?" and then "Bring water", both in the cloud copy.
      const trailhead = mac.messages.write(jane, { text: 'Trailhead at 8?' });
      const bringWater = mac.messages.write(jane, { text: 'Bring water' });
      const { document: trailheadStored } = await syncedWithinBudget('messages', trailhead.guid, trailhead.writtenAtMs);
      const { document: bringWaterStored } = await syncedWithinBudget('messages', bringWater.guid, bringWater.writtenAtMs);

      await withCloudCopyReader(async (reader) => {
        // When the owner replies inline to "Trailhead at 8?" with "Yes, 8 works" from the owner's iPhone.
        const yes = writeLinked(mac.messages, jane, { previous: bringWater, inlineReplyTo: trailhead }, { text: 'Yes, 8 works', fromMe: true });
        // And "+15551234567" then texts the owner "Great", after it.
        const great = writeLinked(mac.messages, jane, { previous: yes }, { text: 'Great' });

        // Then within 5 seconds the cloud copy holds both new messages, each exactly once.
        // And the cloud copy holds exactly 4 messages.
        const messages = await caughtUp(reader, [yes, great], yes.writtenAtMs, SYNC_BUDGET_MS);
        expectEachStoredOnceInOrder(reader, messages, [yes, great], [trailhead, bringWater]);
        // And "Yes, 8 works" has replyToGuid equal to the Messages ID of "Trailhead at 8?".
        expect(messages.get(yes.guid)?.['replyToGuid']).toBe(trailhead.guid);
        // And "Great" has replyToGuid null.
        expect(messages.get(great.guid)?.['replyToGuid']).toBeNull();
        // And "Trailhead at 8?" and "Bring water" have replyToGuid null and the same updatedAt as before.
        for (const [older, stored] of [[trailhead, trailheadStored], [bringWater, bringWaterStored]] as const) {
          expect(messages.get(older.guid)?.['replyToGuid']).toBeNull();
          expectStillStoredOnce(reader, messages, older, stored);
        }
      });
    });
  },
);
