// F006 TSM006, syncing changes keeps the logs and answers to counts: an edit, an emoji tapback and a read receipt reach
// the cloud copy, the app's log counts the updates, reactions and dropped items of each call that carried them with its
// ROWID range, once per confirmed call, the bridge's log holds a counts-only line per call, each answer holds only the
// counts stored, updated, reacted and dropped, neither log nor any answer holds a text, the emoji, the handle or a
// Messages ID, and the owner's own (owner-claim) session still can't read the cloud copy (TS009); and a chunk's skipped
// and withheld counts are logged once, when its call is confirmed, not again on each retry of a failed call; and against
// a bridge one API version behind (as an F005 bridge is), an edit and a love are refused with F003's redeploy status and
// kept, the app syncs nothing more, and once the versions match a restart sends them all, with a read made meanwhile
// (TS021); and a sync call carrying an update and a love, made with Claude Code's access token (for the bridge's MCP
// address), is refused as not signed in, changes nothing and is not logged as pushed, while the app keeps syncing
// (TS022); and a sync call with the app's test token carrying too many items, an update with no field or a too-long
// emoji is refused as a bad request, changes nothing, is not logged as pushed and is quoted by neither the answer nor
// the bridge's log, while a call of updates alone is applied (TS023). The Mac is a fixture (sync-call-record's TSM004 setup, whose stand-in records each sync call and its answer,
// and answers as another API version's bridge when a step says so); the cloud copy is read as an administrator on the
// Firestore emulator.
import { setTimeout as sleep } from 'node:timers/promises';
import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { expect, test, vi } from 'vitest';
import { API_VERSION, MAX_EMOJI_LENGTH } from '../../function/src/api-contract.js';
import { expectNotSignedIn, ownerClaimSession, ownerIdToken } from '../../function/test/support.js';
import { TINY_BLOB } from './attributed-body-fixtures.js';
import { randomPhone, sentinel, sentinelEmoji, Sentinels } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  CLAUDE_ID,
  cloudCopy,
  JANE,
  LOG_WAIT_MS,
  menuShown,
  registeredClientId,
  SERVER_ERROR_STATUS,
  signIn,
  storedMatching,
  storedTokens,
  storedWithText,
  SYNC_BUDGET_MS,
  SYNC_PUSHED_PREFIX,
  syncedWithinBudget,
  waitForMenuLines,
  type LaunchedApp,
} from './support.js';
import {
  appTestCredential,
  expectNotPushed,
  sendSyncCall,
  sentinelSyncCall,
  stopAndStart,
  SYNC_CALL_PATH,
  withRecordedLinkedApp,
  type SyncCall,
} from './sync-call-record.js';

const DENIED = { code: 'permission-denied' };
const ANSWERED_STATUS = 200;
// The app's line for a confirmed sync call: the ROWID range it covers, its counts, and its duration.
const PUSHED_LINE = /^message sync pushed rows (\d+)-(\d+): ((?:\w+=\d+ )+)in \d+ms$/;
// A service the app does not know, whose messages it skips.
const UNKNOWN_SERVICE = 'NotAService';
// The app's log line counting the messages of a chunk stored without their text, by ROWID.
const WITHHELD_LINE = /stored (\d+) messages? without (?:its|their) text: rows (.+)$/;
const SKIPPED_LINE = 'skipped 1 message with an unknown service';
// The retry after the first failed call (5 seconds), and from it the cloud copy holds the text within the sync budget.
const RETRY_BUDGET_MS = 5_000 + SYNC_BUDGET_MS;
// The bridge moved back one API version below the app's (which speaks API_VERSION, the emulator bridge's own), as an
// F005 bridge is.
const BEHIND_VERSION = API_VERSION - 1;
// From the changes, the menu shows the API mismatch within this long.
const MISMATCH_BUDGET_MS = 5_000;
// After the mismatch, the app makes no sync call for at least this long.
const NO_CALL_WINDOW_MS = 10_000;
// From the restart, the cloud copy holds the kept changes within this long.
const RECOVERY_BUDGET_MS = 10_000;
// Linking, the mismatch, the quiet window and the restart's catch-up, with room to spare.
const MISMATCH_TEST_TIMEOUT_MS = 60_000;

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

/** A confirmed sync call's line in the app's log: the ROWID range it covers and its counts, by name. */
type PushedLine = { first: number; last: number; counts: Record<string, number> };

/** The app's lines for confirmed sync calls. */
function pushedLines(logs: string[]): PushedLine[] {
  return logs.flatMap((line) => {
    const match = PUSHED_LINE.exec(line);
    if (match === null) return [];
    const counts = Object.fromEntries((match[3] as string).trim().split(' ').map((count) => count.split('=')).map(([name, value]) => [name, Number(value)]));
    return [{ first: Number(match[1]), last: Number(match[2]), counts }];
  });
}

/** Whether this sync call or log line's counts carry updates or reactions (the calls that carry changes). */
function carriesChanges({ updates = 0, reactions = 0 }: Record<string, number>): boolean {
  return updates > 0 || reactions > 0;
}

/** The counts a sync call's body carries, by name. */
function carriedCounts({ body }: SyncCall): Record<string, number> {
  const input = JSON.parse(body) as { updates?: unknown[]; reactions?: unknown[] };
  return { updates: input.updates?.length ?? 0, reactions: input.reactions?.length ?? 0 };
}

/** The total of one count over these lines' counts. */
function total(counts: Record<string, number>[], name: string): number {
  return counts.reduce((sum, count) => sum + (count[name] ?? 0), 0);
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

/** The answers the stand-in recorded for the sync calls the bridge accepted, each holding only the four counts. */
function countsOnlyAnswers(calls: SyncCall[]): string[] {
  const answers = calls.filter(({ status }) => status === ANSWERED_STATUS).map(({ answer }) => answer ?? '');
  for (const answer of answers) {
    // The app's tRPC client gets the procedure's result in the envelope { result: { data } }.
    const counts = (JSON.parse(answer) as { result?: { data?: unknown } }).result?.data;
    expect(counts).toStrictEqual({ stored: expect.any(Number), updated: expect.any(Number), reacted: expect.any(Number), dropped: expect.any(Number) });
  }
  return answers;
}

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
      const changeCalls = syncCalls.calls.slice(callsBefore).filter((call) => call.status === ANSWERED_STATUS && carriesChanges(carriedCounts(call)));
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
      const answers = countsOnlyAnswers(syncCalls.calls);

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

test("a chunk whose first sync call fails logs its skipped and withheld counts once, when the bridge confirms the call that retries it @TS009", { timeout: 30_000 }, async () => {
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
    // And the app's log counts the skipped text once, and the text stored without its text once, by its ROWID.
    await vi.waitFor(() => expect(launched.logs.filter((line) => line.includes(SKIPPED_LINE))).toHaveLength(1), { timeout: LOG_WAIT_MS });
    expect(launched.logs.flatMap((line) => WITHHELD_LINE.exec(line)?.slice(1) ?? [])).toEqual(['1', String(withheld.rowid)]);
  });
});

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
            expect(menuShown((restarted as LaunchedApp).app).lines[0]).toBe('Linked');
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
      // And Claude Code is connected and holds an access token issued for the bridge's MCP address (its F002 sign-in).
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
