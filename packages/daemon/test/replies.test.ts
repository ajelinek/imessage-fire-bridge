// F006 TSM005, inline replies name the message they answer: the owner's inline reply on the iPhone is stored with
// replyToGuid the answered message's Messages ID (thread_originator_guid), while a plain text after it, linked by
// Messages only to the chat's previous message (reply_to_guid), is stored with replyToGuid null, and the older messages
// are left as they were (TS008). An inline reply naming a Messages ID the bridge would refuse as a document ID (one with
// "/", or one over its length limit) is stored with replyToGuid null and counted by ROWID in the app's log, names
// nothing of that ID in either log, and the text after it still syncs (TS019). On an older macOS's chat.db, without
// F006's columns, texts, a later text, a tapback and a receipt still sync, with no reply link, edit time or unsend time,
// and nothing is logged as an error (TS020). The Mac is a fixture (sync-call-record's TSM004 setup); the cloud copy is
// read as an administrator.
import { expect, test, vi } from 'vitest';
import { MAX_DOCUMENT_ID_LENGTH } from '../../function/src/api-contract.js';
import { sentinel, sentinelOfLength } from './sentinels.js';
import {
  bridgeLogSize,
  caughtUp,
  expectEachStoredOnceInOrder,
  expectNoSecretRunsInLogs,
  expectStillStoredOnce,
  JANE,
  LOG_WAIT_MS,
  storedMatching,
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
        const yes = mac.messages.writeLinked(jane, { previous: bringWater, inlineReplyTo: trailhead }, { text: 'Yes, 8 works', fromMe: true });
        // And "+15551234567" then texts the owner "Great", after it.
        const great = mac.messages.writeLinked(jane, { previous: yes }, { text: 'Great' });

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

// The app's line counting the replies stored without the message they answer, by ROWID.
const REPLY_WITHHELD_LINE = /^message sync stored (\d+) repl(?:y|ies) without the messages? (?:it|they) answers?: rows (.+)$/;

/** @TS019's examples: the Messages ID an inline reply names, made of a sentinel, that the bridge would refuse. */
const REFUSED_REFERENCES: { reference: string; secret: () => string }[] = [
  { reference: 'a Messages ID that contains "/"', secret: () => `${sentinel()}/${sentinel()}` },
  {
    reference: 'a Messages ID of 1,501 characters',
    secret: () => sentinelOfLength(MAX_DOCUMENT_ID_LENGTH + 1),
  },
];

test.each(REFUSED_REFERENCES)(
  'an inline reply naming $reference is stored without the link, counted, and the texts after it still sync @TS019 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ secret: makeSecret }) => {
    const secret = makeSecret();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched }) => {
      // And "+15551234567" texted the owner "Trailhead at 8?", which is in the cloud copy.
      const trailhead = mac.messages.write(jane, { text: 'Trailhead at 8?' });
      await syncedWithinBudget('messages', trailhead.guid, trailhead.writtenAtMs);
      const logOffset = await bridgeLogSize();
      const logsBefore = launched.logs.length;

      await withCloudCopyReader(async (reader) => {
        // When "+15551234567" texts the owner "Yes, 8 works" as an inline reply naming <reference>.
        const yes = mac.messages.writeLinked(jane, { previous: trailhead, inlineReplyTo: { ...trailhead, guid: secret } }, { text: 'Yes, 8 works' });
        // And "+15551234567" then texts the owner "Great", after it.
        const great = mac.messages.writeLinked(jane, { previous: yes }, { text: 'Great' });

        // Then within 5 seconds the cloud copy holds both new messages, each exactly once under its Messages ID.
        // And the cloud copy holds exactly 3 messages.
        const messages = await caughtUp(reader, [yes, great], yes.writtenAtMs, SYNC_BUDGET_MS);
        expectEachStoredOnceInOrder(reader, messages, [yes, great], [trailhead]);
        // And "Yes, 8 works" has text "Yes, 8 works" and replyToGuid null.
        expect(messages.get(yes.guid)?.['text']).toBe('Yes, 8 works');
        expect(messages.get(yes.guid)?.['replyToGuid']).toBeNull();
        // And "Great" has replyToGuid null.
        expect(messages.get(great.guid)?.['replyToGuid']).toBeNull();

        // And the app's log holds a line counting 1 reply stored without the message it answers, with its ROWID.
        await vi.waitFor(
          () => {
            const counted = launched.logs.slice(logsBefore).flatMap((line) => REPLY_WITHHELD_LINE.exec(line)?.slice(1) ?? []);
            expect(counted).toEqual(['1', String(yes.rowid)]);
          },
          { timeout: LOG_WAIT_MS },
        );
      });

      // And neither the app's log nor the bridge's log contains any part of the sentinel (read once the bridge has
      // logged a sync call's request).
      await expectNoSecretRunsInLogs(launched.logs, logOffset, [secret]);
    });
  },
);

// The message columns an older macOS's chat.db lacks: F006's emoji, edit, unsend and inline-reply columns (F005's stay).
const OLDER_MACOS_MISSING_COLUMNS = ['associated_message_emoji', 'date_edited', 'date_retracted', 'thread_originator_guid'];
// An app log line reporting an error: every line the app logs as an error names a failure or an error.
const ERROR_LINE = /failed|error/i;

test(
  "on an older macOS's Messages database, texts, a later text, a tapback and a receipt still sync, with no reply links, edit times or unsend times @TS020 @edgePath",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database is an older macOS's, holding a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(
      async ({ mac, jane, launched }) => {
        await withCloudCopyReader(async (reader) => {
          // When "+15551234567" texts the owner "Trailhead at 8?".
          const trailhead = mac.messages.write(jane, { text: 'Trailhead at 8?' });
          // And the owner then texts "Yes, 8 works" from the owner's iPhone, after it.
          const yes = mac.messages.writeLinked(jane, { previous: trailhead }, { text: 'Yes, 8 works', fromMe: true });
          // And "+15551234567" loves "Yes, 8 works" with a tapback.
          const love = mac.messages.tapback(jane, JANE, yes, { quoting: 'Yes, 8 works' });
          // And Messages records "Yes, 8 works" delivered.
          const deliveredAtMs = mac.messages.markReceipt(yes, 'delivered');

          // Then within 5 seconds the cloud copy holds "Trailhead at 8?" and "Yes, 8 works", each exactly once under its
          // Messages ID.
          // And "Yes, 8 works" has reactions holding exactly the love from "+15551234567", and deliveredAt the row's
          // delivered time.
          const loved = { from: JANE, type: 'love', at: new Date(love.sentAtMs) };
          const yesStored = await storedMatching(yes.guid, { reactions: [loved], deliveredAt: new Date(deliveredAtMs) }, trailhead.writtenAtMs);
          expect(yesStored['reactions']).toEqual([loved]);
          const messages = await caughtUp(reader, [trailhead, yes], trailhead.writtenAtMs, SYNC_BUDGET_MS);
          // And the cloud copy holds exactly 2 messages, and none of them is the tapback.
          expectEachStoredOnceInOrder(reader, messages, [trailhead, yes]);
          expect(messages.has(love.guid)).toBe(false);
          // And both have replyToGuid null, editedAt null and retractedAt null.
          for (const { guid } of [trailhead, yes]) {
            expect(messages.get(guid)).toMatchObject({ replyToGuid: null, editedAt: null, retractedAt: null });
          }
          // And the app's log holds no error line.
          expect(launched.logs.filter((line) => ERROR_LINE.test(line))).toEqual([]);

          // When "+15551234567" texts the owner "Great".
          const great = mac.messages.writeLinked(jane, { previous: yes }, { text: 'Great' });
          // Then within 5 seconds the cloud copy holds "Great", and the cloud copy holds exactly 3 messages.
          const after = await caughtUp(reader, [great], great.writtenAtMs, SYNC_BUDGET_MS);
          expectEachStoredOnceInOrder(reader, after, [great], [trailhead, yes]);
        });
      },
      {},
      { missingColumns: OLDER_MACOS_MISSING_COLUMNS },
    );
  },
);
