// Message sync's privacy: syncing new messages, changes, a history load and a reset leaves no text, handle, name, emoji
// or Messages ID in the app's log, the bridge's log or any answer, and the owner's own (owner-claim) session can't read
// the cloud copy. Refused sync calls (another token, a bad request, an older bridge API) change nothing and quote nothing.
import { setTimeout as sleep } from 'node:timers/promises';
import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { expect, test, vi } from 'vitest';
import { API_VERSION, MAX_EMOJI_LENGTH } from '../../function/src/api-contract.js';
import { expectNotSignedIn, ownerClaimSession, ownerIdToken } from '../../function/test/support.js';
import { attributedBody, TINY_BLOB } from './attributed-body-fixtures.js';
import { answerResetAlert, heldAfterConfirmedCalls, HistoryWriter, wipedCountsLogged } from './history-support.js';
import { randomPhone, runsFoundIn, sentinel, sentinelEmoji, SENTINEL_RUN, Sentinels } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  CLAUDE_ID,
  clearCloudCopy,
  cloudCopy,
  cloudCopyLineShown,
  expectNoSecretRunsInLogs,
  JANE,
  linkOwner,
  LOG_WAIT_MS,
  menuShown,
  MINUTE_MS,
  recordShown,
  registeredClientId,
  remainingBudgetMs,
  RESETTING,
  SERVER_ERROR_STATUS,
  signIn,
  storedMatching,
  storedTokens,
  storedWithText,
  SYNC_BUDGET_MS,
  SYNC_PUSHED_PREFIX,
  syncedWithinBudget,
  UP_TO_DATE,
  waitForMenuLines,
  waitForUpToDate,
  withLaunchedApp,
  withMacFixture,
  type MacFixture,
} from './support.js';
import {
  ANSWERED_STATUS,
  answeredChangeCalls,
  appTestCredential,
  carriesChanges,
  expectNotPushed,
  isWipeCall,
  passCounts,
  pushedLines,
  sendSyncCall,
  sentinelSyncCall,
  stopAndStart,
  SYNC_CALL_PATH,
  total,
  withRecordedLinkedApp,
  type PushedLine,
  type SyncCall,
} from './sync-call-record.js';

const DENIED = { code: 'permission-denied' };

// A service the app does not know, whose messages it skips.
const UNKNOWN_SERVICE = 'NotAService';
// The retry after the first failed call (5 seconds), and from it the cloud copy holds the text within the sync budget.
const RETRY_BUDGET_MS = 5_000 + SYNC_BUDGET_MS;
// The bridge moved back one API version below the app's (which speaks API_VERSION, the emulator bridge's own).
const BEHIND_VERSION = API_VERSION - 1;
// From the changes, the menu shows the API mismatch within this long.
const MISMATCH_BUDGET_MS = 5_000;
// After the mismatch, the app makes no sync call for at least this long.
const NO_CALL_WINDOW_MS = 10_000;
// From the restart, the cloud copy holds the kept changes within this long.
const RECOVERY_BUDGET_MS = 10_000;
// Linking, the mismatch, the quiet window and the restart's catch-up, with room to spare.
const MISMATCH_TEST_TIMEOUT_MS = 60_000;

// From the link or the restart, the menu shows the cloud copy up to date within this long; from choosing Reset, within
// this long.
const LOAD_BUDGET_MS = 30_000;
const RESET_BUDGET_MS = 60_000;
// Linking, the load's budget, the reset's budget and the checks after them, with room to spare.
const HISTORY_TEST_TIMEOUT_MS = 180_000;
// The sentinel history: this many texts in one group chat, a minute apart, the newest a minute before the history is
// written; every so many kept only in attributedBody.
const TEXTS = 250;
const ATTRIBUTED_BODY_EVERY = 10;
// The reset removes every text and the group chat.
const REMOVED = TEXTS + 1;
// The resumed load's app is stopped after this many confirmed push calls.
const CONFIRMED_BEFORE_STOP = 1;

/**
 * One row of @TS023's examples: the problem with the test's sync call, and its body, made of sentinels, on the stored
 * message with this Messages ID.
 */
type BadChanges = { problem: string; body: (sentinels: Sentinels, messageGuid: string) => object };

// @TS023's first row: 201 items in all, one over the bridge's limit, and no kind over it alone.
const OVER_LIMIT = { messages: 100, updates: 60, reactions: 41 };
// The text the well-formed call after the refused one gives the stored message.
const UPDATED_TEXT = 'Before, updated';

const BAD_CHANGES: BadChanges[] = [
  {
    problem: '201 items in all: 100 new messages with their chat, 60 updates of "Before" and 41 reactions on it',
    body: (s, messageGuid) => ({
      ...sentinelSyncCall(s, { messages: OVER_LIMIT.messages }),
      updates: Array.from({ length: OVER_LIMIT.updates }, () => ({ messageGuid, text: s.next() })),
      reactions: Array.from({ length: OVER_LIMIT.reactions }, () => ({ messageGuid, from: s.next(), type: 'love', at: Date.now() })),
    }),
  },
  {
    problem: 'an update of "Before" that carries nothing but its Messages ID',
    body: (_s, messageGuid) => ({ messages: [], chats: [], updates: [{ messageGuid }] }),
  },
  {
    problem: `an emoji tapback on "Before" whose emoji is ${MAX_EMOJI_LENGTH + 1} characters`,
    body: (s, messageGuid) => ({ messages: [], chats: [], reactions: [{ messageGuid, from: s.next(), type: 'emoji', emoji: s.emoji(MAX_EMOJI_LENGTH + 1), at: Date.now() }] }),
  },
];

/** The sentinel history as written before the link: its writer, every sentinel planted, and when the link started. */
type SentinelHistory = { history: HistoryWriter; secrets: string[]; linkedFromMs: number };
/** A history load's lines in the app's log: the lines that open it (by default its started line), and the messages its pushed lines carry (by default every text). */
type LoggedLoad = { opening?: string[]; messages?: number };

test("syncing leaves no text, handle, name or Messages ID in either log, and the owner's own session still can't read the cloud copy @TS007 @happyPath", async () => {
  // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
  await clearCloudCopy();
  const first = sentinel('First');
  const last = sentinel('Last');
  const email = `${sentinel('mail').toLowerCase()}@example.com`;
  const phone = randomPhone();
  const groupName = sentinel('Group ');
  const plainText = sentinel('Plain text ');
  const bodyText = sentinel('Body text ');
  await withMacFixture(async (mac) => {
    // And the Contacts hold a card whose first and last names are sentinels, with a sentinel email address.
    mac.contacts.addCard({ first, last, emails: [email] });
    // And the Mac's Messages database holds an iMessage group chat whose name is a sentinel, with that email and a
    // sentinel phone number.
    const chat = mac.messages.groupChat([email, phone], 'iMessage', groupName);

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched, keychain) => {
      await linkOwner(launched);
      const clientId = await registeredClientId(keychain);
      const logOffset = await bridgeLogSize();

      // When the test writes, in one transaction, a sentinel text from the email and then one stored only in the
      // attributed body from the phone.
      const [fromEmail, fromPhone] = mac.messages.transaction(() => [
        mac.messages.write(chat, { from: email, text: plainText }),
        mac.messages.write(chat, { from: phone, text: null, attributedBody: attributedBody(bodyText) }),
      ]);

      // Then within 5 seconds the cloud copy holds both messages, with the sentinel texts and the sentinel names.
      await syncedWithinBudget('messages', fromPhone.guid, fromEmail.writtenAtMs);
      await syncedWithinBudget('messages', fromEmail.guid, fromEmail.writtenAtMs);
      const messages = await cloudCopy('messages');
      expect(messages.get(fromEmail.guid)).toMatchObject({ text: plainText, senderHandle: email, senderName: `${first} ${last}` });
      expect(messages.get(fromPhone.guid)).toMatchObject({ text: bodyText, senderHandle: phone, senderName: null });
      const stored = (await cloudCopy('chats')).get(chat.guid);
      expect(stored).toMatchObject({ displayName: groupName });
      expect(stored?.['participants']).toContainEqual({ handle: email, name: `${first} ${last}` });

      // And the app's log holds a line for the sync pass with its message count, ROWID range and duration.
      const passLine = new RegExp(`^message sync pushed rows ${fromEmail.rowid}-${fromPhone.rowid}: messages=2 chats=1 in \\d+ms$`);
      await vi.waitFor(() => expect(launched.logs).toContainEqual(expect.stringMatching(passLine)), { timeout: LOG_WAIT_MS });

      // And the bridge's log holds a line reading "sync pushed: messages=2 chats=1 client=<the app's client id>".
      await bridgeLogLinesWithin(logOffset, (lines) => {
        const pushed = lines.filter((line) => line.includes(SYNC_PUSHED_PREFIX));
        expect(pushed).toEqual([expect.stringContaining(`${SYNC_PUSHED_PREFIX} messages=2 chats=1 client=${clientId}`)]);
        expect(pushed[0]).not.toMatch(new RegExp(`client=${clientId}[\\w-]`));
      });

      // And the owner-claim session is denied a read of either message and a read of the chat, and a query of the
      // messages collection and of the chats collection.
      await expectOwnerClaimDenied((await storedTokens(keychain)).access_token, [fromEmail.guid, fromPhone.guid], chat.guid);

      // And neither log contains any sentinel text, handle, name, group name, or either message's or the chat's
      // Messages ID: both are searched whole, once the bridge has written the scenario's last request's output.
      const secrets = [plainText, bodyText, email, phone, phone.slice(1), first, last, groupName, fromEmail.guid, fromPhone.guid, chat.guid];
      const bridgeLog = await scenarioBridgeLog(logOffset, clientId);
      const appLog = launched.logs.join('\n');
      expect(secrets.filter((secret) => appLog.includes(secret))).toEqual([]);
      expect(secrets.filter((secret) => bridgeLog.includes(secret))).toEqual([]);
    }, mac.appOptions);
  });
});

test(
  "syncing an edit, an emoji tapback and a receipt leaves no text, emoji, handle or Messages ID in either log, answers with counts only, and the owner's own session still can't read the cloud copy @TS009 @happyPath",
  { timeout: 30_000 },
  async () => {
    const email = `${sentinel('mail').toLowerCase()}@example.com`;
    const oldText = sentinel('Old text ');
    const newText = sentinel('New text ');
    const ownerText = sentinel('Owner text ');
    const emoji = sentinelEmoji();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, syncCalls, launched, keychain }) => {
      // And the Mac's Messages database holds a one-to-one iMessage chat with a sentinel email address.
      const chat = mac.messages.oneToOneChat(email, 'iMessage');
      const clientId = await registeredClientId(keychain);
      // And the sentinel email address texted the owner a sentinel text, which is in the cloud copy.
      const received = mac.messages.write(chat, { from: email, text: oldText });
      await syncedWithinBudget('messages', received.guid, received.writtenAtMs);
      // And the owner sent a second sentinel text from the owner's iPhone, which is in the cloud copy.
      const sent = mac.messages.write(chat, { text: ownerText, fromMe: true });
      await syncedWithinBudget('messages', sent.guid, sent.writtenAtMs);
      const logOffset = await bridgeLogSize();
      const callsBefore = syncCalls.calls.length;
      const logsBefore = launched.logs.length;

      // When the sentinel email address edits its text to a new sentinel text.
      const editedAtMs = mac.messages.edit(received, { text: newText });
      // And the sentinel email address reacts to the owner's text with an emoji tapback whose emoji is a sentinel emoji
      // sequence.
      const tapback = mac.messages.tapback(chat, email, sent, { quoting: ownerText, kind: 'emoji', emoji });
      // And Messages records the owner's text read.
      const readAtMs = mac.messages.markReceipt(sent, 'read');

      // Then within 5 seconds the cloud copy holds the edit, the emoji tapback and the read time on their messages.
      const edited = await storedWithText(received.guid, newText, editedAtMs);
      expect(edited['editedAt']).toEqual(new Date(editedAtMs));
      const reaction = { from: email, type: 'emoji', emoji, at: new Date(tapback.sentAtMs) };
      const read = await storedMatching(sent.guid, { reactions: [reaction], readAt: new Date(readAtMs) }, editedAtMs);
      expect(read['reactions']).toEqual([reaction]);

      // And the app's log holds, for the calls that carried them, lines counting, in total, 2 updates, 1 reaction and 0
      // dropped, with their ROWID ranges, each logged once.
      const changeLines = await vi.waitFor(
        () => {
          const lines = pushedLines(launched.logs.slice(logsBefore)).filter(({ counts }) => carriesChanges(counts));
          expect([total(lines.map(({ counts }) => counts), 'updates'), total(lines.map(({ counts }) => counts), 'reactions')]).toEqual([2, 1]);
          return lines;
        },
        { timeout: LOG_WAIT_MS },
      );
      expect(changeLines.map(({ counts }) => counts['dropped'])).toEqual(changeLines.map(() => 0));
      const changeCalls = answeredChangeCalls(syncCalls.calls.slice(callsBefore));
      expect(changeLines).toHaveLength(changeCalls.length);
      const updateLines = changeLines.filter(({ counts }) => (counts['updates'] ?? 0) > 0);
      expect(updateLines.filter((line) => line.first < received.rowid || line.last > sent.rowid)).toEqual([]);
      expect([received.rowid, sent.rowid].map((rowid) => updateLines.some((line) => covers(line, rowid)))).toEqual([true, true]);
      expect(changeLines.filter(({ counts }) => (counts['reactions'] ?? 0) > 0).map((line) => covers(line, tapback.rowid))).toEqual([true]);

      // And the bridge's log holds a line for each of those calls with counts only (read once the last call's request
      // line follows its line).
      const bridgeLog = await bridgeLogLinesWithin(logOffset, (lines) => {
        const pushed = lines.flatMap((line) => (line.includes(SYNC_PUSHED_PREFIX) ? [line.slice(line.indexOf(SYNC_PUSHED_PREFIX))] : []));
        expect(pushed.filter((line) => !bridgeCountsLine(clientId).test(line))).toEqual([]);
        const changeCounts = pushed.map(bridgeCounts).filter(carriesChanges);
        expect(changeCounts).toHaveLength(changeCalls.length);
        expect([total(changeCounts, 'updates'), total(changeCounts, 'reactions'), total(changeCounts, 'dropped')]).toEqual([2, 1, 0]);
        const lastPushedAt = lines.findLastIndex((line) => line.includes(SYNC_PUSHED_PREFIX));
        expect(lines.slice(lastPushedAt + 1)).toContainEqual(expect.stringContaining('http POST /trpc'));
        return lines.join('\n');
      });

      // And each answer to those sync calls, as the test stand-in records it, holds only the counts stored, updated,
      // reacted and dropped.
      const answered = syncCalls.calls.filter(({ status }) => status === ANSWERED_STATUS);
      answered.forEach(expectCountsOnlyAnswer);
      const answers = answered.map(({ answer }) => answer ?? '');

      // And neither the app's log, the bridge's log nor any recorded answer contains any sentinel text (old or new), the
      // sentinel emoji, the sentinel email address, or either message's or the chat's Messages ID.
      const secrets = [oldText, newText, ownerText, emoji, email, received.guid, sent.guid, chat.guid, tapback.guid];
      for (const searched of [launched.logs.join('\n'), bridgeLog, answers.join('\n')]) {
        expect(secrets.filter((secret) => searched.includes(secret))).toEqual([]);
      }

      // And the owner-claim session is denied a read of either message and of the chat, and a query of the messages
      // collection and of the chats collection.
      await expectOwnerClaimDenied((await storedTokens(keychain)).access_token, [received.guid, sent.guid], chat.guid);
    });
  },
);

test(
  "a chunk whose first sync call fails logs its skipped and withheld counts once, when the bridge confirms the call that retries it @TS009",
  { timeout: 30_000 },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, and the app is linked as the owner.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" and one on a service the app
    // does not know.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, launched }) => {
      const unknown = mac.messages.oneToOneChat(randomPhone(), UNKNOWN_SERVICE);
      // And the bridge will answer the app's first sync call with a server error, and its later ones as usual.
      syncCalls.answerWith((index) => (index === 0 ? SERVER_ERROR_STATUS : undefined));
      // When, in one transaction, a text arrives in the unknown chat and a text whose attributed body holds no text
      // arrives from "+15551234567".
      const [, withheld] = mac.messages.transaction(() => [mac.messages.write(unknown, { text: 'Unknown service' }), mac.messages.write(jane, { text: null, attributedBody: TINY_BLOB })]);

      // Then the call that retries it is confirmed, and the cloud copy holds the text without its text.
      await storedWithText(withheld.guid, null, withheld.writtenAtMs, { budgetMs: RETRY_BUDGET_MS });
      expect(syncCalls.calls.map(({ status }) => status)).toEqual([SERVER_ERROR_STATUS, ANSWERED_STATUS]);
      // And the app's log counts the skipped text and the text stored without its text once, in one pass's line.
      await vi.waitFor(() => expect(passCounts(launched.logs)).toEqual([{ unknownService: 1, textWithheld: 1 }]), { timeout: LOG_WAIT_MS });
    });
  },
);

test(
  'against a bridge one API version behind, the app shows the redeploy status and keeps its changes until the versions match, then sends them all @TS021 @errorPath',
  { timeout: MISMATCH_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address (through the test's stand-in).
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, bridge, launched, keychain, options }) => {
      // And "+15551234567" texted the owner "Dinner at 6?", which is in the cloud copy with no reactions.
      // And the test records every field of "Dinner at 6?".
      const dinner = mac.messages.write(jane, { text: 'Dinner at 6?' });
      const { document: recorded } = await syncedWithinBudget('messages', dinner.guid, dinner.writtenAtMs);
      expect(recorded['reactions']).toBeUndefined();

      // When the bridge has moved back to an API version one below the app's.
      bridge.answerAsApiVersion(BEHIND_VERSION, SYNC_CALL_PATH);
      // And "+15551234567" edits "Dinner at 6?" to "Dinner at 7?".
      const editedAtMs = mac.messages.edit(dinner, { text: 'Dinner at 7?' });
      // And the owner loves "Dinner at 6?" with a tapback from the Mac.
      const love = mac.messages.tapback(jane, JANE, dinner, { quoting: 'Dinner at 6?', fromMe: true });
      // Then within 5 seconds the menu shows "Needs attention: redeploy the bridge".
      // And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's, one
      // below it.
      await waitForMenuLines(launched.app, ['Needs attention: redeploy the bridge', `App API v${API_VERSION}, bridge API v${BEHIND_VERSION}.`], MISMATCH_BUDGET_MS);
      // And "Dinner at 6?" still has every field as recorded.
      expect((await cloudCopy('messages')).get(dinner.guid)).toEqual(recorded);

      // When Messages records "Dinner at 6?" read by the owner on the Mac.
      const callsBefore = syncCalls.calls.length;
      const readAtMs = mac.messages.markReceipt(dinner, 'read');
      // Then the app makes no further sync call within 10 seconds.
      await sleep(NO_CALL_WINDOW_MS);
      expect(syncCalls.calls).toHaveLength(callsBefore);

      // When the bridge is back on the app's API version.
      // And the app's main process is stopped and started again.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: async () => bridge.answerAgain(),
          resumed: async (startedAtMs, restarted) => {
            // Then the menu shows "Linked".
            expect(menuShown(restarted.app).lines[0]).toBe('Linked');
            // And within 10 seconds "Dinner at 6?" in the cloud copy has text "Dinner at 7?", editedAt and readAt the
            // row's times, reactions exactly the love from "me", and a new updatedAt.
            const loveEntry = { from: 'me', type: 'love', at: new Date(love.sentAtMs) };
            const caughtUp = await storedMatching(
              dinner.guid,
              { text: 'Dinner at 7?', editedAt: new Date(editedAtMs), readAt: new Date(readAtMs), reactions: [loveEntry] },
              startedAtMs,
              { before: recorded, budgetMs: RECOVERY_BUDGET_MS },
            );
            expect(caughtUp['reactions']).toEqual([loveEntry]);
            // And the cloud copy holds exactly 1 message, and no tapback is a message.
            expect([...(await cloudCopy('messages')).keys()]).toEqual([dinner.guid]);
          },
        },
      );
    });
  },
);

test(
  "a sync call carrying an update and a love for a stored text, made with Claude Code's access token, is refused as not signed in and changes nothing @TS022 @errorPath",
  { timeout: 30_000 },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the owner's account exists and is enabled (the suite's emulator owner).
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And Claude Code is connected and holds an access token issued for the bridge's MCP address (its own sign-in).
      const claudeCode = (await signIn(CLAUDE_ID, await ownerIdToken())).access_token;
      // And "+15551234567" texted the owner "Before", which is in the cloud copy with no reactions.
      const before = mac.messages.write(jane, { text: 'Before' });
      const { document: recorded } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      expect(recorded['reactions']).toBeUndefined();
      // And the test records every field of "Before" and of its chat.
      const recordedChat = (await cloudCopy('chats')).get(jane.guid);
      expect(recordedChat).toBeDefined();

      // When the test sends a well-formed sync call carrying an update of its text to a sentinel text and a love from
      // "+15551234567" for "Before", with Claude Code's access token for the bridge's MCP address, at the bridge's API
      // version.
      const body = JSON.stringify({
        messages: [],
        chats: [],
        updates: [{ messageGuid: before.guid, text: sentinel('Sentinel ') }],
        reactions: [{ messageGuid: before.guid, from: JANE, type: 'love', at: Date.now() }],
      });
      const logOffset = await bridgeLogSize();
      const response = await sendSyncCall({ accessToken: claudeCode, apiVersion: String(API_VERSION) }, body);

      // Then the answer is not signed in (401).
      expectNotSignedIn(response);
      // And "Before" and its chat have every field as recorded, updatedAt included.
      expect((await cloudCopy('messages')).get(before.guid)).toEqual(recorded);
      expect((await cloudCopy('chats')).get(jane.guid)).toEqual(recordedChat);
      // And the bridge's log holds no "sync pushed" line for that call (read once it holds the call's request line).
      await expectNotPushed(logOffset, response);

      // And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds.
      const next = mac.messages.write(jane, { text: 'After the refused call' });
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
    });
  },
);

test.each(BAD_CHANGES)(
  "a sync call with $problem is refused as a bad request (400), changes nothing, and neither the answer nor the bridge's log quotes any of it, while a call of updates alone is applied @TS023 @errorPath",
  { timeout: 30_000 },
  async ({ body }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the owner's account exists and is enabled (the suite's emulator owner).
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, keychain }) => {
      // And the test holds the app's test token for the bridge's public address (minted while the app's access token
      // from the sign-in is still live).
      const credential = await appTestCredential(keychain);
      // And "+15551234567" texted the owner "Before", which is in the cloud copy with no reactions.
      // And the test records every field of "Before".
      const before = mac.messages.write(jane, { text: 'Before' });
      const { document: recorded } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      expect(recorded['reactions']).toBeUndefined();

      // When the test sends, with the app's test token at the bridge's API version, a sync call with <problem>, whose
      // texts, handles, emoji and new Messages IDs are sentinels.
      const sentinels = new Sentinels();
      const logOffset = await bridgeLogSize();
      const response = await sendSyncCall(credential, JSON.stringify(body(sentinels, before.guid)));
      const answer = await response.text();

      // Then the answer is a bad request (400).
      expect(response.status).toBe(400);
      // And "Before" has every field as recorded, and the cloud copy holds exactly 1 message.
      const messages = await cloudCopy('messages');
      expect(messages.get(before.guid)).toEqual(recorded);
      expect([...messages.keys()]).toEqual([before.guid]);
      // And the bridge's log holds no "sync pushed" line (read once it holds the call's request line).
      const bridgeLog = await expectNotPushed(logOffset, response);
      // And neither the answer nor the bridge's log contains any part of any sentinel, nor "Before"'s Messages ID.
      for (const searched of [answer, bridgeLog]) {
        expect(sentinels.runsIn(searched)).toEqual([]);
        expect(searched).not.toContain(before.guid);
      }

      // And a well-formed sync call carrying only an update of "Before"'s text, sent next with the same token, is
      // applied: "Before" has that text and a new updatedAt.
      const sentAtMs = Date.now();
      const update = JSON.stringify({ messages: [], chats: [], updates: [{ messageGuid: before.guid, text: UPDATED_TEXT }] });
      expect((await sendSyncCall(credential, update)).status).toBe(ANSWERED_STATUS);
      await storedWithText(before.guid, UPDATED_TEXT, sentAtMs, { before: recorded });
    });
  },
);

test(
  'a history load and a reset of a sentinel history leave no text, handle, name, GUID or Messages ID in either log, and the wipe answers with counts only @TS008 @happyPath',
  { timeout: HISTORY_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    const logOffset = await bridgeLogSize();
    let written: SentinelHistory | undefined;
    await withRecordedLinkedApp(
      async ({ launched: { app, logs }, keychain, syncCalls, alerts }) => {
        const { history, secrets, linkedFromMs } = written as SentinelHistory;
        // Then within 30 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's Messages
        // database.
        await waitForUpToDate(app, remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS));
        await history.expectCloudCopyMatches();
        await loggedLoad(logs, {});

        // When the owner chooses "Reset Cloud Copy…" from the menu and then "Reset" in the alert.
        const shown = recordShown(app, cloudCopyLineShown);
        const logsBefore = logs.length;
        const callsBefore = syncCalls.calls.length;
        const chosenAtMs = await answerResetAlert(app, alerts, 'Reset');
        // Then within 60 seconds the menu shows "Cloud copy up to date" after "Resetting cloud copy…", and the cloud
        // copy matches the Mac's Messages database.
        await vi.waitFor(() => expect([shown[0], shown.at(-1)]).toEqual([RESETTING, UP_TO_DATE]), { timeout: remainingBudgetMs(chosenAtMs, RESET_BUDGET_MS), interval: 50 });
        await history.expectCloudCopyMatches();

        // And the app's log holds the reset's started line, a wiped line with counts and duration for each wipe call,
        // then the reload's load lines.
        const wipes = syncCalls.calls.slice(callsBefore).filter(isWipeCall);
        const wipedLine = /^message sync wiped: deleted=\d+ done=(true|false) in \d+ms$/;
        const resetLogs = logs.slice(logsBefore);
        const started = resetLogs.indexOf('message sync reset started');
        expect(started).toBeGreaterThanOrEqual(0);
        expect(resetLogs.slice(started).filter((line) => wipedLine.test(line))).toHaveLength(wipes.length);
        await loggedLoad(resetLogs.slice(started), {});

        // And the bridge's log holds a "sync wiped: messages=<n> chats=<n> client=<the app's client ID>" line for each
        // wipe call, together counting every document removed.
        const logged = await wipedCountsLogged(logOffset, await registeredClientId(keychain), wipes.length);
        expect(logged.reduce((sum, count) => sum + count, 0)).toBe(REMOVED);
        // And each answer to the app's wipe calls, as the test stand-in records it, holds only the count deleted and
        // whether it is done.
        wipes.forEach(expectCountsOnlyAnswer);
        // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
        await expectNoSentinel(secrets, logOffset, logs, syncCalls.calls);
      },
      {},
      {},
      // And the Mac's Messages database holds 250 texts in a group chat whose name, chat GUID, members' handles and
      // Contacts names, texts and Messages IDs are sentinels.
      // When the owner links the app to the bridge.
      (mac) => {
        written = writeSentinelHistory(mac);
      },
    );
  },
);

test(
  'a resumed first-run load of a sentinel history leaves no text, handle, name, GUID or Messages ID in either log, and its answers carry counts only @TS019 @edgePath',
  { timeout: HISTORY_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    const logOffset = await bridgeLogSize();
    let written: SentinelHistory | undefined;
    let held: Promise<SyncCall> | undefined;
    await withRecordedLinkedApp(
      async (linked) => {
        const { history, secrets } = written as SentinelHistory;
        // And the owner has linked the app to the bridge, and the app is stopped after its 1st confirmed push call.
        await held;
        const [first] = linked.syncCalls.calls;
        await stopAndStart(linked, {
          // (The stand-in passes the app's calls on again once it is stopped.)
          whilePaused: () => Promise.resolve(linked.syncCalls.answerWith(() => undefined)),
          // When the app's main process is started again.
          resumed: async (startedAtMs, { app, logs }) => {
            // Then within 30 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's
            // Messages database.
            await waitForUpToDate(app, remainingBudgetMs(startedAtMs, LOAD_BUDGET_MS));
            await history.expectCloudCopyMatches();
            // And the app's log holds the resumed load's lines: from the ROWID its 1st push call confirmed, the texts after it.
            const confirmed = first?.rowids ?? [];
            await loggedLoad(logs, { opening: [`message sync history load resumed: rows 0-${TEXTS} from row ${Math.max(...confirmed)}`], messages: TEXTS - confirmed.length });
            // And each answer to the app's sync calls, as the test stand-in records it, holds only counts.
            const { calls } = linked.syncCalls;
            calls.filter(({ answer }) => answer !== undefined).forEach(expectCountsOnlyAnswer);
            // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
            await expectNoSentinel(secrets, logOffset, [...linked.launched.logs, ...logs], calls);
          },
        });
      },
      {},
      {},
      // And the Mac's Messages database holds the sentinel history (the stop scripted before the link, so the app has
      // made no more calls by then).
      (mac, _jane, _launched, syncCalls) => {
        written = writeSentinelHistory(mac);
        held = heldAfterConfirmedCalls(syncCalls, CONFIRMED_BEFORE_STOP, LOAD_BUDGET_MS);
      },
    );
  },
);

/**
 * The owner-claim session for this access token is denied a read of each of these messages and of the chat, and a
 * query of the messages collection and of the chats collection.
 */
async function expectOwnerClaimDenied(accessToken: string, messageGuids: string[], chatGuid: string): Promise<void> {
  const session = await ownerClaimSession(accessToken);
  try {
    for (const guid of messageGuids) await expect(getDoc(doc(session.db, 'messages', guid))).rejects.toMatchObject(DENIED);
    await expect(getDoc(doc(session.db, 'chats', chatGuid))).rejects.toMatchObject(DENIED);
    await expect(getDocs(collection(session.db, 'messages'))).rejects.toMatchObject(DENIED);
    await expect(getDocs(collection(session.db, 'chats'))).rejects.toMatchObject(DENIED);
  } finally {
    await session.close();
  }
}

/**
 * A sync call's recorded answer holds only counts: a push call's the counts stored, updated, reacted and dropped; a
 * wipe call's the count deleted and whether it is done.
 */
function expectCountsOnlyAnswer(call: SyncCall): void {
  const data = isWipeCall(call)
    ? { deleted: expect.any(Number), done: expect.any(Boolean) }
    : { stored: expect.any(Number), updated: expect.any(Number), reacted: expect.any(Number), dropped: expect.any(Number) };
  expect([call.status, JSON.parse(call.answer ?? '{}')]).toStrictEqual([ANSWERED_STATUS, { result: { data } }]);
}

/**
 * The bridge's whole log since `offset`, read once it holds the scenario's trailing output: the sync push's own
 * request line after its "sync pushed:" line, and the /firebase-token exchange's token and request lines.
 */
async function scenarioBridgeLog(offset: number, clientId: string): Promise<string> {
  return bridgeLogLinesWithin(offset, (lines) => {
    const pushedAt = lines.findIndex((line) => line.includes(SYNC_PUSHED_PREFIX));
    expect(lines.slice(pushedAt + 1)).toContainEqual(expect.stringContaining('http POST /trpc'));
    expect(lines).toContainEqual(expect.stringContaining(`firebase token issued: client=${clientId}`));
    expect(lines).toContainEqual(expect.stringContaining('http POST /firebase-token 200'));
    return lines.join('\n');
  });
}

/** Whether this line's ROWID range covers this ROWID. */
function covers({ first, last }: PushedLine, rowid: number): boolean {
  return first <= rowid && rowid <= last;
}

/** The bridge's line for a sync call, from its "sync pushed:" prefix on, with only counts and the app's client id. */
function bridgeCountsLine(clientId: string): RegExp {
  return new RegExp(`^${SYNC_PUSHED_PREFIX} messages=\\d+ chats=\\d+ client=${clientId} updates=\\d+ reactions=\\d+ updated=\\d+ reacted=\\d+ dropped=\\d+(?![\\w-])`);
}

/** A bridge line's counts, by name. */
function bridgeCounts(line: string): Record<string, number> {
  return Object.fromEntries([...line.matchAll(/(\w+)=(\d+)/g)].map(([, name, value]) => [name, Number(value)]));
}

/**
 * Writes the sentinel history: two members, each with a Contacts card whose first and last names are sentinels and
 * whose handle is a sentinel email address, in a group chat whose name and chat identifier are sentinels; then TEXTS
 * sentinel texts from them in turn, each with a sentinel Messages ID. Gives the writer and every sentinel planted.
 */
function writeSentinelHistory({ messages, contacts }: MacFixture): SentinelHistory {
  const secrets: string[] = [];
  const planted = (value: string): string => {
    secrets.push(value);
    return value;
  };
  const members = [0, 1].map(() => {
    const handle = `${planted(sentinel().toLowerCase())}@example.com`;
    const [first, last] = [planted(sentinel()), planted(sentinel())];
    contacts.addCard({ first, last, emails: [handle] });
    return { handle, name: `${first} ${last}` };
  });
  const groupName = planted(sentinel());
  const group = messages.groupChat(members.map(({ handle }) => handle), 'iMessage', groupName, `chat${planted(sentinel())}`);
  const history = new HistoryWriter(messages, { groupName, contactNames: new Map(members.map(({ handle, name }) => [handle, name])) });
  const newestAtMs = Date.now() - MINUTE_MS;
  messages.transaction(() => {
    for (let index = 0; index < TEXTS; index += 1) {
      history.text(group, {
        text: planted(sentinel()),
        guid: planted(sentinel()),
        from: members[index % members.length]?.handle,
        attributedBodyOnly: index % ATTRIBUTED_BODY_EVERY === 0,
        sentAtMs: newestAtMs - (TEXTS - 1 - index) * MINUTE_MS,
      });
    }
  });
  return { history, secrets, linkedFromMs: Date.now() };
}

/**
 * The app's lines for a history load from ROWID 0 up to every text: the lines that open it, in order (by default its
 * started line), the pushed lines with their counts, ROWID ranges and durations, carrying these messages (by default
 * every text), and a finished line with its ROWID range and duration.
 */
async function loggedLoad(logs: string[], { opening = [`message sync history load started: rows 0-${TEXTS}`], messages = TEXTS }: LoggedLoad): Promise<void> {
  const finishedLine = new RegExp(`^message sync history load finished: rows 0-${TEXTS} in \\d+ms$`);
  await vi.waitFor(
    () => {
      const opened = opening.map((expected) => logs.indexOf(expected));
      const started = opened.at(-1) ?? -1;
      const finished = logs.findIndex((line, index) => index > started && finishedLine.test(line));
      expect([opened.every((index, nth) => index > (opened[nth - 1] ?? -1)), finished > started]).toEqual([true, true]);
      const pushed = pushedLines(logs.slice(started, finished));
      expect([total(pushed.map(({ counts }) => counts), 'messages'), pushed.at(-1)?.last]).toEqual([messages, TEXTS]);
    },
    { timeout: LOG_WAIT_MS },
  );
}

/** Neither these app log lines, the bridge's log since this offset nor any of these calls' answers holds any part of any sentinel. */
async function expectNoSentinel(secrets: string[], logOffset: number, logs: string[], calls: SyncCall[]): Promise<void> {
  await expectNoSecretRunsInLogs(logs, logOffset, secrets);
  const answers = calls.map(({ answer }) => answer ?? '').join('\n');
  expect(runsFoundIn(answers, secrets, SENTINEL_RUN)).toEqual([]);
}
