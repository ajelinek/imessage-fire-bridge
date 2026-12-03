// F007 TSM001 round 2: the first-run history load's edges, on "a small history of <n> texts" (small-history.ts,
// written before the app first links) in place of the fixture history. A text Messages never filed under a chat, at or
// below the load's target, is skipped and counted rather than waited for, and deleting the newest texts while the load
// runs (the bridge's answer to the app's first push call held meanwhile, as sync-call-record's holdNthAnswer has it)
// still lets it finish, with no rebuild prompt; after a restart the finished load is not rerun (history-support's
// afterQuietRestart), and a new text with no chat link still holds back the texts after it until its link is written
// (TS009). A text whose own Messages ID is over the bridge's 1,500-byte limit (a two-byte ID, sentinels.ts) is left out
// and counted by ROWID, so the load carries on, and a reply naming it is stored without it; the same over-long ID sent
// straight to the bridge (sync-call-record's well-formed call, with the app's test token) is refused before any write,
// while an ID of exactly 1,500 bytes is stored (TS010); a text in a chat whose chat GUID is over 1,500 bytes is left out
// and counted the same way. A Messages folder watch that failed at start (the folder set aside while the app links) is
// set again on a later pass, so a new text is stored well before the safety poll. The cloud copy is read as an administrator and compared with
// the cloud copy the rows still in chat.db should give (HistoryWriter), and a test reader on it checks that no message
// was stored ahead of a lower ROWID.
import { renameSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { MAX_DOCUMENT_ID_LENGTH } from '../../function/src/api-contract.js';
import { afterQuietRestart } from './history-support.js';
import { runsFoundIn, SENTINEL_RUN, twoByteId } from './sentinels.js';
import { deleteNewestTexts, linkedWithSmallHistory } from './small-history.js';
import {
  bridgeLogSize,
  caughtUp,
  clearCloudCopy,
  cloudCopy,
  expectEachStoredOnceInOrder,
  expectNoSecretRunsInLogs,
  LOG_WAIT_MS,
  menuLinesShown,
  REBUILD_PROMPT,
  remainingBudgetMs,
  SYNC_BUDGET_MS,
  waitForUpToDate,
  withCloudCopyReader,
  type WrittenMessage,
} from './support.js';
import { appTestCredential, expectNotPushed, holdNthAnswer, PUSH_PROCEDURE, sendSyncCall, wellFormedSyncCall, withRecordedLinkedApp, type AnswerHold } from './sync-call-record.js';

// The small history's texts, the one written with no chat link (by its place, 1 for the first), and how many of the
// newest are deleted while the load runs (TS009).
const SMALL_HISTORY_TEXTS = 500;
const UNFILED_TEXT = 100;
const DELETED_NEWEST = 2;
// The texts still in chat.db with their chat link once the newest are deleted.
const STORED_TEXTS = SMALL_HISTORY_TEXTS - 1 - DELETED_NEWEST;
// The menu shows the cloud copy up to date within this long: from the held answer's release (TS009), or from linking
// (TS010).
const LOAD_BUDGET_MS = 30_000;
// Linking, the load, the restart's 10 quiet seconds and the texts after it, with room to spare.
const TEST_TIMEOUT_MS = 120_000;
// The small history's texts for TS010, and by their place (1 for the first) "Long ID", whose Messages ID is a two-byte
// ID of 1,000 characters (2,000 bytes), and "Reply to it", an inline reply naming it.
const LONG_ID_HISTORY_TEXTS = 300;
const LONG_ID_TEXT = 100;
const REPLY_TEXT = 200;
const LONG_ID_CHARACTERS = 1_000;
// The longest two-byte ID the bridge takes as a Messages ID (750 characters, 1,500 bytes), and one character more.
const LONGEST_ID_CHARACTERS = MAX_DOCUMENT_ID_LENGTH / 2;
const REFUSED_ID_CHARACTERS = LONGEST_ID_CHARACTERS + 1;
// Where the Messages folder waits while it is not there (the folder watch test).
const SET_ASIDE = '.set-aside';

test(
  'a history load over a text Messages never filed under a chat, whose newest texts are deleted while it runs, finishes promptly with everything else stored, and new texts still wait for their chat link @TS009 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    await clearCloudCopy();
    // And a test reader is watching the cloud copy.
    await withCloudCopyReader((reader) =>
      // And the Mac's Messages database holds a small history of 500 texts, except that the 100th was written with no
      // chat link.
      // When the owner links the app to the bridge.
      linkedWithSmallHistory<{ firstAnswer: AnswerHold }>(
        { texts: SMALL_HISTORY_TEXTS, each: (nth) => (nth === UNFILED_TEXT ? { chatLink: false } : {}) },
        async ({ mac, jane, syncCalls, launched, keychain, options }, { history, fixture, firstAnswer }) => {
          // And the newest 2 texts are deleted from the Mac's Messages database while the bridge's answer to the app's
          // 1st push call is held, and that answer is then released.
          await firstAnswer.reached;
          deleteNewestTexts(history, mac.messages, DELETED_NEWEST);
          firstAnswer.release();

          // Then within 30 seconds the menu shows "Cloud copy up to date".
          await waitForUpToDate(launched.app, LOAD_BUDGET_MS);
          // And the cloud copy holds the 497 texts that are still in the Mac's Messages database with their chat link,
          // each exactly once under its Messages ID, and no other message.
          expect(history.texts).toHaveLength(STORED_TEXTS);
          const messages = await caughtUp(reader, history.texts, Date.now(), SYNC_BUDGET_MS);
          await history.expectCloudCopyMatches();
          // And at no point did the test reader see a message stored without every message of a lower ROWID that the
          // cloud copy ends up holding.
          expectEachStoredOnceInOrder(reader, messages, history.texts);
          // And the app's log holds a line counting 1 skipped row, with its ROWID and no text.
          const unfiled = fixture.written[UNFILED_TEXT - 1] as WrittenMessage;
          expect(launched.logs).toContain(`message sync skipped 1 message with no chat link: rows ${unfiled.rowid}`);
          // And the menu shows no rebuild prompt.
          expect(menuLinesShown(launched.app).map(({ line }) => line)).not.toContain(REBUILD_PROMPT);

          // When the app is restarted.
          // Then 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the restart
          // are only "Cloud copy up to date".
          // And the app has made no push call since the restart.
          await afterQuietRestart({ launched, keychain, options }, syncCalls, async () => {
            // When "+15551234567" texts the owner "Unfiled later", written with no chat link yet.
            const unfiledLater = mac.messages.write(jane, { text: 'Unfiled later', chatLink: false });
            // And "+15551234567" texts the owner "Filed later".
            const filedLater = mac.messages.write(jane, { text: 'Filed later' });
            // Then after 5 seconds neither text is in the cloud copy.
            await delay(remainingBudgetMs(filedLater.writtenAtMs, SYNC_BUDGET_MS));
            const held = await cloudCopy('messages');
            expect([unfiledLater, filedLater].filter(({ guid }) => held.has(guid))).toEqual([]);
            // When Messages adds "Unfiled later"'s chat link.
            mac.messages.addChatLink(jane, unfiledLater);
            // Then within 5 seconds the cloud copy holds "Unfiled later" and "Filed later", each exactly once.
            // And the test reader saw "Unfiled later" stored before "Filed later".
            const after = await caughtUp(reader, [unfiledLater, filedLater], Date.now(), SYNC_BUDGET_MS);
            expectEachStoredOnceInOrder(reader, after, [unfiledLater, filedLater], history.texts);
          });
        },
        (_app, syncCalls) => ({ firstAnswer: holdNthAnswer(syncCalls, PUSH_PROCEDURE, 1) }),
      ),
    );
  },
);

test(
  'a history load over a Messages ID longer than 1,500 bytes leaves that message out and carries on, and the bridge refuses such an ID sent to it directly @TS010 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    // And the owner's account exists and is enabled (the suite's emulator owner).
    await clearCloudCopy();
    const longId = twoByteId(LONG_ID_CHARACTERS);
    const logOffset = await bridgeLogSize();
    await withCloudCopyReader((reader) =>
      // And the Mac's Messages database holds a small history of 300 texts, among them "Long ID", whose Messages ID is
      // a two-byte ID of 1,000 characters, and later "Reply to it", an inline reply naming "Long ID".
      // When the owner links the app to the bridge.
      linkedWithSmallHistory(
        { texts: LONG_ID_HISTORY_TEXTS, each: (nth, before) => (nth === LONG_ID_TEXT ? { text: 'Long ID', guid: longId } : nth === REPLY_TEXT ? { text: 'Reply to it', inlineReplyTo: before[LONG_ID_TEXT - 1] } : {}) },
        async ({ mac, jane, launched, keychain }, { history, fixture }) => {
          // Then within 30 seconds the menu shows "Cloud copy up to date".
          await waitForUpToDate(launched.app, LOAD_BUDGET_MS);
          // And the cloud copy holds the other 299 texts, each exactly once under its Messages ID, and no message for
          // "Long ID".
          const longIdText = fixture.written[LONG_ID_TEXT - 1] as WrittenMessage;
          const reply = fixture.written[REPLY_TEXT - 1] as WrittenMessage;
          const others = history.texts.filter(({ guid }) => guid !== longId);
          expect(others).toHaveLength(LONG_ID_HISTORY_TEXTS - 1);
          const messages = await caughtUp(reader, others, Date.now(), SYNC_BUDGET_MS);
          expectEachStoredOnceInOrder(reader, messages, others);
          // And "Reply to it" has text "Reply to it" and replyToGuid null.
          expect(messages.get(reply.guid)).toMatchObject({ text: 'Reply to it', replyToGuid: null });
          // And the app's log holds a line counting 1 message left out, with its ROWID, and a line counting 1 reply
          // stored without the message it answers, with its ROWID.
          expect(launched.logs).toContain(`message sync left out 1 message with a Messages ID the bridge would refuse: rows ${longIdText.rowid}`);
          expect(launched.logs).toContain(`message sync stored 1 reply without the message it answers: rows ${reply.rowid}`);
          // And neither the app's log nor the bridge's log contains any part of "Long ID"'s Messages ID.
          await expectNoSecretRunsInLogs(launched.logs, logOffset, [longId]);
          // And the menu shows no rebuild prompt.
          expect(menuLinesShown(launched.app).map(({ line }) => line)).not.toContain(REBUILD_PROMPT);

          // When the test sends, with the app's test token at the bridge's API version, a well-formed sync call of a
          // new message whose Messages ID is a two-byte ID of 751 characters.
          const credential = await appTestCredential(keychain);
          const refusedId = twoByteId(REFUSED_ID_CHARACTERS);
          const callOffset = await bridgeLogSize();
          const refused = await sendSyncCall(credential, syncCallWithMessageId(refusedId));
          // Then the answer is a bad request (400).
          const answer = await refused.text();
          expect(refused.status).toBe(400);
          // And the cloud copy holds exactly 299 messages, and the bridge's log holds no "sync pushed" line for that
          // call.
          expect((await cloudCopy('messages')).size).toBe(LONG_ID_HISTORY_TEXTS - 1);
          const bridgeLog = await expectNotPushed(callOffset, refused);
          // And neither the answer nor the bridge's log contains any part of that Messages ID.
          for (const searched of [answer, bridgeLog]) expect(runsFoundIn(searched, [refusedId], SENTINEL_RUN)).toEqual([]);

          // When the test sends, with the same token, a well-formed sync call of a new message whose Messages ID is a
          // two-byte ID of 750 characters.
          const longestId = twoByteId(LONGEST_ID_CHARACTERS);
          expect((await sendSyncCall(credential, syncCallWithMessageId(longestId))).status).toBe(200);
          // Then the cloud copy holds that message under that Messages ID, and holds exactly 300 messages.
          const withLongest = await cloudCopy('messages');
          expect(withLongest.has(longestId)).toBe(true);
          expect(withLongest.size).toBe(LONG_ID_HISTORY_TEXTS);

          // When "+15551234567" texts the owner "After the load".
          const afterLoad = mac.messages.write(jane, { text: 'After the load' });
          // Then within 5 seconds the cloud copy holds "After the load" exactly once.
          await caughtUp(reader, [afterLoad], afterLoad.writtenAtMs, SYNC_BUDGET_MS);
          expect(reader.added.get(afterLoad.guid)).toBe(1);
        },
        () => ({}),
      ),
    );
  },
);

test(
  'a history load over a text in a chat whose chat GUID is over 1,500 bytes but within 1,500 UTF-16 units leaves that message out, counts it and finishes @TS010 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    await clearCloudCopy();
    const identifier = twoByteId(REFUSED_ID_CHARACTERS);
    const logOffset = await bridgeLogSize();
    await withCloudCopyReader((reader) =>
      // And the Mac's Messages database holds a small history of 300 texts, the 100th of them in a group whose chat
      // identifier is a two-byte ID of 751 characters (a chat GUID of 1,513 bytes, 762 UTF-16 units).
      // When the owner links the app to the bridge.
      linkedWithSmallHistory(
        { texts: LONG_ID_HISTORY_TEXTS, refusedChat: { nth: LONG_ID_TEXT, identifier } },
        async ({ launched }, { history, fixture }) => {
          // Then within 30 seconds the menu shows "Cloud copy up to date".
          await waitForUpToDate(launched.app, LOAD_BUDGET_MS);
          // And the cloud copy holds the other 299 texts, each exactly once under its Messages ID, and not that text.
          const refusedText = fixture.written[LONG_ID_TEXT - 1] as WrittenMessage;
          expect(history.texts).toHaveLength(LONG_ID_HISTORY_TEXTS - 1);
          const messages = await caughtUp(reader, history.texts, Date.now(), SYNC_BUDGET_MS);
          expectEachStoredOnceInOrder(reader, messages, history.texts);
          expect(messages.has(refusedText.guid)).toBe(false);
          // And the app's log holds a line counting 1 message left out, with its ROWID.
          expect(launched.logs).toContain(`message sync left out 1 message with a chat ID the bridge would refuse: rows ${refusedText.rowid}`);
          // And neither the app's log nor the bridge's log contains any part of that chat GUID.
          await expectNoSecretRunsInLogs(launched.logs, logOffset, [identifier]);
        },
        () => ({}),
      ),
    );
  },
);

test(
  'a Messages folder watch that fails at start is set again on a later pass, so a new text is stored promptly once the folder is there @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    let messagesDir = '';
    await withCloudCopyReader((reader) =>
      withRecordedLinkedApp(
        async ({ mac, jane, launched }) => {
          // Then the app's log holds a failure watching the Messages folder.
          await vi.waitFor(() => expect(launched.logs).toContainEqual(expect.stringContaining('watching the Messages folder failed')), { timeout: LOG_WAIT_MS });
          // When the Messages folder is there again.
          renameSync(`${messagesDir}${SET_ASIDE}`, messagesDir);
          // Then within 30 seconds the menu shows "Cloud copy up to date" (a retried pass).
          await waitForUpToDate(launched.app, LOAD_BUDGET_MS);
          // When "+15551234567" texts the owner "After the folder is back".
          const afterFolder = mac.messages.write(jane, { text: 'After the folder is back' });
          // Then within 5 seconds (the safety poll is 10 minutes) the cloud copy holds it exactly once.
          await caughtUp(reader, [afterFolder], afterFolder.writtenAtMs, SYNC_BUDGET_MS);
          expect(reader.added.get(afterFolder.guid)).toBe(1);
        },
        {},
        {},
        // Given the Mac's Messages folder is not there when the owner links the app (it is set aside).
        (mac) => {
          messagesDir = mac.appOptions.messageSync.messagesDir;
          renameSync(messagesDir, `${messagesDir}${SET_ASIDE}`);
        },
      ),
    );
  },
);

// A well-formed sync call (sync-call-record's) of one new message with this Messages ID, as JSON (TS010).
function syncCallWithMessageId(messageGuid: string): string {
  const call = wellFormedSyncCall();
  return JSON.stringify({ ...call, messages: call.messages.map((message) => ({ ...message, messageGuid })) });
}
