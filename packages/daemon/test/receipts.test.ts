// F006 TSM003, delivered and read times reach the stored messages: Messages recording the owner's sent text delivered
// and then read, and the owner reading a received text on the Mac, each lands on that message's document within the
// sync budget (deliveredAt or readAt the row's time to the millisecond, the other receipt as it was, and a new
// updatedAt), and nothing else of either message changes (TS006). The Mac is a fixture (sync-call-record's TSM004
// setup, with the safety poll lengthened beyond the scenario); the cloud copy is read as an administrator.
import { expect, test, vi } from 'vitest';
import { CLOUD_COPY_POLL_MS, cloudCopy, remainingBudgetMs, SYNC_BUDGET_MS, syncedWithinBudget, type SyncedDocument } from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the two texts and the three receipts within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;

/** A stored message's updatedAt, in epoch ms. */
function updatedAtMs(document: SyncedDocument): number {
  return (document['updatedAt'] as Date).getTime();
}

/**
 * The stored message once its receipt field holds this time and its updatedAt has moved past the one it had before,
 * failing if it does not within the sync budget of the receipt.
 */
function storedWithReceipt(guid: string, field: 'deliveredAt' | 'readAt', atMs: number, before: SyncedDocument): Promise<SyncedDocument> {
  return vi.waitFor(
    async () => {
      const document = (await cloudCopy('messages')).get(guid);
      expect(document?.[field]).toEqual(new Date(atMs));
      expect(updatedAtMs(document as SyncedDocument)).toBeGreaterThan(updatedAtMs(before));
      return document as SyncedDocument;
    },
    { timeout: remainingBudgetMs(atMs, SYNC_BUDGET_MS), interval: CLOUD_COPY_POLL_MS },
  );
}

/** The fields a receipt leaves as first stored. */
function firstStoredFields({ text, sentAt, isOtp }: SyncedDocument): SyncedDocument {
  return { text, sentAt, isOtp };
}

test(
  "a sent text's delivered and read times, and a received text's read time, reach the stored messages as Messages records them @TS006 @happyPath",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And the owner sent "On my way" from the Mac to "+15551234567", which is in the cloud copy with deliveredAt null
      // and readAt null.
      const onMyWay = mac.messages.write(jane, { text: 'On my way', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', onMyWay.guid, onMyWay.writtenAtMs);
      expect(sent).toMatchObject({ deliveredAt: null, readAt: null });
      // And "+15551234567" texted the owner "Call me when you land", which is in the cloud copy with readAt null.
      const callMe = mac.messages.write(jane, { text: 'Call me when you land' });
      const { document: received } = await syncedWithinBudget('messages', callMe.guid, callMe.writtenAtMs);
      expect(received).toMatchObject({ readAt: null });

      // When Messages records "On my way" delivered.
      const deliveredAtMs = mac.messages.markReceipt(onMyWay, 'delivered');
      // Then within 5 seconds "On my way" in the cloud copy has deliveredAt the row's delivered time to the millisecond,
      // readAt null and a new updatedAt.
      const delivered = await storedWithReceipt(onMyWay.guid, 'deliveredAt', deliveredAtMs, sent);
      expect(delivered['readAt']).toBeNull();

      // When Messages records "On my way" read by "+15551234567".
      const readAtMs = mac.messages.markReceipt(onMyWay, 'read');
      // Then within 5 seconds "On my way" has readAt the row's read time to the millisecond, the same deliveredAt and a
      // new updatedAt.
      const read = await storedWithReceipt(onMyWay.guid, 'readAt', readAtMs, delivered);
      expect(read['deliveredAt']).toEqual(new Date(deliveredAtMs));

      // When Messages records "Call me when you land" read by the owner on the Mac.
      const ownerReadAtMs = mac.messages.markReceipt(callMe, 'read');
      // Then within 5 seconds "Call me when you land" has readAt the row's read time to the millisecond and a new
      // updatedAt.
      await storedWithReceipt(callMe.guid, 'readAt', ownerReadAtMs, received);

      // And both messages still have their text, sentAt and isOtp as first stored, and no editedAt or retractedAt.
      const messages = await cloudCopy('messages');
      for (const [message, first] of [[onMyWay, sent], [callMe, received]] as const) {
        expect(messages.get(message.guid)).toMatchObject({ ...firstStoredFields(first), editedAt: null, retractedAt: null });
      }
      // And the cloud copy holds exactly 2 messages.
      expect([...messages.keys()].sort()).toEqual([onMyWay.guid, callMe.guid].sort());
    });
  },
);
