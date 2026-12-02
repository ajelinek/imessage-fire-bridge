// F006 TSM008, a row the bridge would refuse no longer stalls sync (Q1): the Mac applies F005's insert limits before it
// sends, so a text from a member whose handle is empty or over 320 characters is stored with senderHandle and
// senderName null, a group name or a Contacts name over 1,000 characters is cut to its first 1,000, and a group of 201
// participants keeps its first 200, each counted in the app's log by ROWID with no content, and the text after it still
// syncs within seconds (TS025). The Mac is a fixture (sync-call-record's TSM004 setup); the cloud copy is read as an
// administrator.
import { expect, test, vi } from 'vitest';
import { MAX_HANDLE_LENGTH, MAX_NAME_LENGTH, MAX_PARTICIPANTS } from '../../function/src/api-contract.js';
import { sentinelOfLength } from './sentinels.js';
import {
  bridgeLogSize,
  caughtUp,
  cloudCopy,
  expectEachStoredOnceInOrder,
  expectNoSecretRunsInLogs,
  JANE,
  LOG_WAIT_MS,
  SYNC_BUDGET_MS,
  withCloudCopyReader,
  type FixtureChat,
  type MacFixture,
  type SyncedDocument,
} from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the refused row's text and the text after it within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;
const BOB = 'bob@example.com';
const TEXT = 'Trailhead at 8?';

/** Where an example's text arrives: its chat, the member who sends it, and the sentinels it is made of. */
type Arrival = { chat: FixtureChat; from: string; secrets: string[] };
/** A stored participant, as the cloud copy holds it. */
type Participant = { handle: string; name: string | null };
/** @TS025's examples: the text's arrival, what it is stored with, and the app's line counting it. */
type RefusedRow = {
  row: string;
  arrive(mac: MacFixture, jane: FixtureChat): Arrival;
  expectStored(message: SyncedDocument, chat: SyncedDocument | undefined, arrival: Arrival): void;
  counted: Counted;
};
/** The app's line counting an example's row: the line, and its count (at least that many when not pinned exactly). */
type Counted = { line: RegExp; count: number; atLeast?: boolean };

// The app's lines counting what it left out or cut, by ROWID: the count, then the ROWIDs.
const HANDLE_LEFT_OUT_LINE = /^message sync left out (\d+) handles? the bridge would refuse: rows (.+)$/;
const NAME_CUT_LINE = /^message sync cut (\d+) names? to the bridge's limit: rows (.+)$/;
const PARTICIPANT_LEFT_OUT_LINE = /^message sync left out (\d+) participants? the bridge would refuse: rows (.+)$/;

// The 201 members of the large group besides the owner: "+15551234567", then 200 numbers that are no one's.
const LARGE_GROUP = [JANE, ...Array.from({ length: MAX_PARTICIPANTS }, (_, index) => `+1555900${String(index).padStart(4, '0')}`)];

// An email handle within the bridge's limit as chat.db holds it but over it as stored: lowercasing turns each "İ"
// (U+0130) into two UTF-16 code units, so its 312 units become 412.
const GROWING_EMAIL = `${'İ'.repeat(100)}${sentinelOfLength(MAX_HANDLE_LENGTH - 120)}@example.com`;

// A text from this refused member, stored with no sender, in a chat stored without it.
function fromRefusedMember(handle: string): Omit<RefusedRow, 'row'> {
  return {
    arrive: (mac) => ({ chat: mac.messages.groupChat([handle, JANE]), from: handle, secrets: handle.length > 0 ? [handle] : [] }),
    expectStored: (message, chat) => {
      expect(message).toMatchObject({ senderHandle: null, senderName: null });
      expect(chat).toBeDefined();
      expect(chat?.['participantHandles']).toEqual([JANE]);
    },
    counted: { line: HANDLE_LEFT_OUT_LINE, count: 1 },
  };
}

const REFUSED_ROWS: RefusedRow[] = [
  { row: 'from a member whose handle is empty', ...fromRefusedMember('') },
  { row: 'from a member whose handle is 321 characters', ...fromRefusedMember(sentinelOfLength(MAX_HANDLE_LENGTH + 1)) },
  { row: 'from a member whose email is within 320 characters but over it as stored', ...fromRefusedMember(GROWING_EMAIL) },
  {
    row: 'in a group whose name is 1,001 characters',
    arrive: (mac) => {
      const name = sentinelOfLength(MAX_NAME_LENGTH + 1);
      return { chat: mac.messages.groupChat([JANE, BOB], 'iMessage', name), from: JANE, secrets: [name] };
    },
    expectStored: (_message, chat, { secrets: [name] }) => {
      expect(chat?.['displayName']).toBe(name?.slice(0, MAX_NAME_LENGTH));
    },
    counted: { line: NAME_CUT_LINE, count: 1 },
  },
  {
    row: 'from a sender whose Contacts name is 1,001 characters',
    arrive: (mac, jane) => {
      const name = sentinelOfLength(MAX_NAME_LENGTH + 1);
      mac.contacts.addCard({ first: name, phones: [JANE] });
      return { chat: jane, from: JANE, secrets: [name] };
    },
    expectStored: (message, chat, { secrets: [name] }) => {
      const cut = name?.slice(0, MAX_NAME_LENGTH);
      expect(message['senderName']).toBe(cut);
      expect((chat?.['participants'] as Participant[]).find(({ handle }) => handle === JANE)?.name).toBe(cut);
    },
    // The names it cut: the senderName and that participant's name, at least (the line's count is not pinned beyond
    // that).
    counted: { line: NAME_CUT_LINE, count: 2, atLeast: true },
  },
  {
    row: 'in a group of 201 participants',
    arrive: (mac) => ({ chat: mac.messages.groupChat(LARGE_GROUP), from: JANE, secrets: [] }),
    expectStored: (_message, chat) => {
      // The first 200 as the app reads them from chat.db: in handle order, as the fixture wrote them.
      const kept = LARGE_GROUP.slice(0, MAX_PARTICIPANTS).sort();
      expect([...(chat?.['participantHandles'] as string[])].sort()).toEqual(kept);
      expect((chat?.['participants'] as Participant[]).map(({ handle }) => handle).sort()).toEqual(kept);
    },
    counted: { line: PARTICIPANT_LEFT_OUT_LINE, count: 1 },
  },
];

test.each(REFUSED_ROWS)(
  'a text $row is stored within the limits, counted with no content, and the next text after it syncs within seconds @TS025 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ arrive, expectStored, counted }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched }) => {
      const logOffset = await bridgeLogSize();
      const logsBefore = launched.logs.length;

      await withCloudCopyReader(async (reader) => {
        // When <arrival>.
        const arrival = arrive(mac, jane);
        const text = mac.messages.write(arrival.chat, { from: arrival.from, text: TEXT });

        // Then within 5 seconds the cloud copy holds that text exactly once under its Messages ID, with <stored>.
        const messages = await caughtUp(reader, [text], text.writtenAtMs, SYNC_BUDGET_MS);
        expectEachStoredOnceInOrder(reader, messages, [text]);
        const stored = messages.get(text.guid) as SyncedDocument;
        expect(stored['text']).toBe(TEXT);
        expectStored(stored, (await cloudCopy('chats')).get(arrival.chat.guid), arrival);

        // And the app's log holds a line counting the <counted>, with its ROWID range.
        await vi.waitFor(
          () => {
            const [count, rows, ...more] = launched.logs.slice(logsBefore).flatMap((line) => counted.line.exec(line)?.slice(1) ?? []);
            if (counted.atLeast === true) expect(Number(count)).toBeGreaterThanOrEqual(counted.count);
            else expect(Number(count)).toBe(counted.count);
            expect(rows).toBe(String(text.rowid));
            expect(more).toEqual([]);
          },
          { timeout: LOG_WAIT_MS },
        );

        // And neither the app's log nor the bridge's log contains any part of a sentinel.
        await expectNoSecretRunsInLogs(launched.logs, logOffset, arrival.secrets);

        // When "+15551234567" texts the owner "Next" in that text's chat.
        const next = mac.messages.write(arrival.chat, { from: JANE, text: 'Next' });
        // Then within 5 seconds the cloud copy holds "Next", and the cloud copy holds exactly 2 messages.
        const after = await caughtUp(reader, [next], next.writtenAtMs, SYNC_BUDGET_MS);
        expectEachStoredOnceInOrder(reader, after, [next], [text]);
      });
    });
  },
);
