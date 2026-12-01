// F006 TSM006, syncing changes keeps the logs and answers to counts: an edit, an emoji tapback and a read receipt reach
// the cloud copy, the app's log counts the updates, reactions and dropped items of each call that carried them with its
// ROWID range, once per confirmed call, the bridge's log holds a counts-only line per call, each answer holds only the
// counts stored, updated, reacted and dropped, neither log nor any answer holds a text, the emoji, the handle or a
// Messages ID, and the owner's own (owner-claim) session still can't read the cloud copy (TS009); and a chunk's skipped
// and withheld counts are logged once, when its call is confirmed, not again on each retry of a failed call. The Mac is
// a fixture (sync-call-record's TSM004 setup, whose stand-in records each sync call and its answer); the cloud copy is
// read as an administrator on the Firestore emulator.
import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { expect, test, vi } from 'vitest';
import { ownerClaimSession } from '../../function/test/support.js';
import { TINY_BLOB } from './attributed-body-fixtures.js';
import { randomPhone, sentinel, sentinelEmoji } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  LOG_WAIT_MS,
  registeredClientId,
  remainingBudgetMs,
  SERVER_ERROR_STATUS,
  storedTokens,
  storedWithText,
  SYNC_BUDGET_MS,
  SYNC_PUSHED_PREFIX,
  syncedWithinBudget,
} from './support.js';
import { withRecordedLinkedApp, type SyncCall } from './sync-call-record.js';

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
      await vi.waitFor(
        async () => {
          const stored = (await cloudCopy('messages')).get(sent.guid);
          expect(stored?.['reactions']).toEqual([{ from: email, type: 'emoji', emoji, at: new Date(tapback.sentAtMs) }]);
          expect(stored?.['readAt']).toEqual(new Date(readAtMs));
        },
        { timeout: remainingBudgetMs(editedAtMs, SYNC_BUDGET_MS), interval: CLOUD_COPY_POLL_MS },
      );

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
    await vi.waitFor(async () => expect((await cloudCopy('messages')).get(withheld.guid)?.['text']).toBeNull(), { timeout: RETRY_BUDGET_MS, interval: CLOUD_COPY_POLL_MS });
    expect(syncCalls.calls.map(({ status }) => status)).toEqual([SERVER_ERROR_STATUS, ANSWERED_STATUS]);
    // And the app's log counts the skipped text once, and the text stored without its text once, by its ROWID.
    await vi.waitFor(() => expect(launched.logs.filter((line) => line.includes(SKIPPED_LINE))).toHaveLength(1), { timeout: LOG_WAIT_MS });
    expect(launched.logs.flatMap((line) => WITHHELD_LINE.exec(line)?.slice(1) ?? [])).toEqual(['1', String(withheld.rowid)]);
  });
});
