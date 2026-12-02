// F006 TSM003, delivered and read times reach the stored messages: Messages recording the owner's sent text delivered
// and then read, and the owner reading a received text on the Mac, each lands on that message's document within the
// sync budget (deliveredAt or readAt the row's time to the millisecond, the other receipt as it was, and a new
// updatedAt), and nothing else of either message changes (TS006); a read time stamped days ahead by another device's
// clock is stored as stamped, and the changes after it, before and after a restart of the app, still arrive (TS014);
// delivered and read times that Messages later sets back to unset are never cleared, while an edit to the same text
// still arrives, and neither it nor a restart rewrites the chat (TS015).
// The Mac is a fixture (sync-call-record's TSM004
// setup, with the safety poll lengthened beyond the scenario); the cloud copy is read as an administrator.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { cloudCopy, fieldsOf, storedMatching, storedWithText, syncedWithinBudget, waitForMenuLines, withRestartedApp, type LaunchedApp } from './support.js';
import { stopAndStart, withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the two texts and the three receipts within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;
// The fields a receipt leaves as first stored.
const FIRST_STORED_FIELDS = ['text', 'sentAt', 'isOtp'];
// Linking, the two texts, the two receipts, the restart and the edit within their budgets, with room to spare.
const RESTART_TEST_TIMEOUT_MS = 60_000;
// How far ahead of the Mac's clock another device stamps a read time.
const FUTURE_STAMP_MS = 2 * 24 * 60 * 60 * 1_000;
// The fields a future-stamped read time set, which later changes and a restart leave as they were.
const READ_FIELDS = ['readAt', 'updatedAt'];
// How long after the restarted app shows "Linked" the test checks the edited message is as it was.
const AFTER_LINKED_MS = 10_000;
// The receipt times a later unset in Messages leaves as they were.
const RECEIPT_FIELDS = ['deliveredAt', 'readAt'];
// The fields an edit set, with the receipt times, which a restart leaves as they were.
const EDITED_FIELDS = ['text', 'editedAt', 'updatedAt', ...RECEIPT_FIELDS];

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
      const delivered = await storedMatching(onMyWay.guid, { deliveredAt: new Date(deliveredAtMs) }, deliveredAtMs, { before: sent });
      expect(delivered['readAt']).toBeNull();

      // When Messages records "On my way" read by "+15551234567".
      const readAtMs = mac.messages.markReceipt(onMyWay, 'read');
      // Then within 5 seconds "On my way" has readAt the row's read time to the millisecond, the same deliveredAt and a
      // new updatedAt.
      const read = await storedMatching(onMyWay.guid, { readAt: new Date(readAtMs) }, readAtMs, { before: delivered });
      expect(read['deliveredAt']).toEqual(new Date(deliveredAtMs));

      // When Messages records "Call me when you land" read by the owner on the Mac.
      const ownerReadAtMs = mac.messages.markReceipt(callMe, 'read');
      // Then within 5 seconds "Call me when you land" has readAt the row's read time to the millisecond and a new
      // updatedAt.
      await storedMatching(callMe.guid, { readAt: new Date(ownerReadAtMs) }, ownerReadAtMs, { before: received });

      // And both messages still have their text, sentAt and isOtp as first stored, and no editedAt or retractedAt.
      const messages = await cloudCopy('messages');
      for (const [message, first] of [[onMyWay, sent], [callMe, received]] as const) {
        expect(messages.get(message.guid)).toMatchObject({ ...fieldsOf(first, FIRST_STORED_FIELDS), editedAt: null, retractedAt: null });
      }
      // And the cloud copy holds exactly 2 messages.
      expect([...messages.keys()].sort()).toEqual([onMyWay.guid, callMe.guid].sort());
    });
  },
);

test(
  "a read time stamped in the future by another device's clock is stored, and the changes made after it, before and after a restart, still arrive @TS014 @edgePath",
  { timeout: RESTART_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched, keychain, options }) => {
      // And the owner sent "On my way" from the Mac to "+15551234567", which is in the cloud copy with readAt null.
      const onMyWay = mac.messages.write(jane, { text: 'On my way', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', onMyWay.guid, onMyWay.writtenAtMs);
      expect(sent).toMatchObject({ readAt: null });
      // And "+15551234567" texted the owner "Running late", which is in the cloud copy with readAt null.
      const runningLate = mac.messages.write(jane, { text: 'Running late' });
      const { document: received } = await syncedWithinBudget('messages', runningLate.guid, runningLate.writtenAtMs);
      expect(received).toMatchObject({ readAt: null });

      // When Messages records "On my way" read by "+15551234567", with a read time stamped 2 days ahead of the Mac's
      // clock.
      const stampedAtMs = Date.now();
      const futureReadAtMs = mac.messages.markReceipt(onMyWay, 'read', stampedAtMs + FUTURE_STAMP_MS);
      // Then within 5 seconds "On my way" in the cloud copy has readAt that stamped time, to the millisecond, and a new
      // updatedAt.
      const futureRead = await storedMatching(onMyWay.guid, { readAt: new Date(futureReadAtMs) }, stampedAtMs, { before: sent });

      // When Messages records "Running late" read by the owner on the Mac.
      const ownerReadAtMs = mac.messages.markReceipt(runningLate, 'read');
      // Then within 5 seconds "Running late" has readAt the row's read time to the millisecond and a new updatedAt.
      const ownerRead = await storedMatching(runningLate.guid, { readAt: new Date(ownerReadAtMs) }, ownerReadAtMs, { before: received });

      // When the app is restarted.
      await launched.app.stop();
      await withRestartedApp(
        keychain,
        async (restarted) => {
          await restarted.app.start();
          // And, once the menu shows "Linked" again, "+15551234567" edits "Running late" to "Running later".
          await waitForMenuLines(restarted.app, ['Linked']);
          const editedAtMs = mac.messages.edit(runningLate, { text: 'Running later' });
          // Then within 5 seconds "Running late" in the cloud copy has text "Running later", editedAt the row's edit
          // time and a new updatedAt.
          const edited = await storedWithText(runningLate.guid, 'Running later', editedAtMs, { before: ownerRead });
          expect(edited['editedAt']).toEqual(new Date(editedAtMs));
          // And "On my way" still has readAt the stamped time and the same updatedAt as after its read time arrived.
          const messages = await cloudCopy('messages');
          expect(fieldsOf(messages.get(onMyWay.guid), READ_FIELDS)).toEqual(fieldsOf(futureRead, READ_FIELDS));
          // And the cloud copy holds exactly 2 messages.
          expect([...messages.keys()].sort()).toEqual([onMyWay.guid, runningLate.guid].sort());
        },
        options,
      );
    });
  },
);

test(
  "delivered and read times that later read as unset in Messages are never cleared, while an edit to the same text still arrives and the chat is not rewritten @TS015 @edgePath",
  { timeout: RESTART_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched, keychain, options }) => {
      // And the owner sent "On my way" from the Mac to "+15551234567", which Messages recorded delivered and read, and
      // which is in the cloud copy with those times.
      const onMyWay = mac.messages.write(jane, { text: 'On my way', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', onMyWay.guid, onMyWay.writtenAtMs);
      const deliveredAtMs = mac.messages.markReceipt(onMyWay, 'delivered');
      const readAtMs = mac.messages.markReceipt(onMyWay, 'read');
      const receipted = { deliveredAt: new Date(deliveredAtMs), readAt: new Date(readAtMs) };
      // And the test notes "On my way" and the chat in the cloud copy as they are now.
      const noted = await storedMatching(onMyWay.guid, receipted, deliveredAtMs, { before: sent });
      const notedChat = (await cloudCopy('chats')).get(jane.guid);

      // When Messages sets "On my way"'s delivered and read times back to unset.
      mac.messages.markReceipt(onMyWay, 'delivered', null);
      mac.messages.markReceipt(onMyWay, 'read', null);
      // And the owner edits "On my way" to "On my way, 5 min" from the Mac.
      const editedAtMs = mac.messages.edit(onMyWay, { text: 'On my way, 5 min' });
      // Then within 5 seconds "On my way" in the cloud copy has text "On my way, 5 min", editedAt the row's edit time
      // and a new updatedAt.
      const edited = await storedWithText(onMyWay.guid, 'On my way, 5 min', editedAtMs, { before: noted });
      expect(edited['editedAt']).toEqual(new Date(editedAtMs));
      // And its deliveredAt and readAt are the times the test noted.
      expect(fieldsOf(edited, RECEIPT_FIELDS)).toEqual(fieldsOf(noted, RECEIPT_FIELDS));

      // When the app is restarted.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: async () => {},
          resumed: async (_resumedAtMs, restarted) => {
            // Then 10 seconds after the menu shows "Linked" again, "On my way" still has text "On my way, 5 min", the
            // deliveredAt and readAt the test noted, and the same updatedAt as after its edit.
            await waitForMenuLines((restarted as LaunchedApp).app, ['Linked']);
            await delay(AFTER_LINKED_MS);
            const messages = await cloudCopy('messages');
            expect(fieldsOf(messages.get(onMyWay.guid), EDITED_FIELDS)).toEqual(fieldsOf(edited, EDITED_FIELDS));
            // And the chat in the cloud copy is exactly as the test noted it, its lastMessageAt and syncedAt included.
            expect((await cloudCopy('chats')).get(jane.guid)).toEqual(notedChat);
            // And the cloud copy holds exactly 1 message.
            expect([...messages.keys()]).toEqual([onMyWay.guid]);
          },
        },
      );
    });
  },
);
