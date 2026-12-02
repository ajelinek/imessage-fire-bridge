// F006 TSM002, tapbacks show on the message they react to: a tapback of any kind (the emoji kind with its emoji), from
// the other person or from the owner's iPhone, addressed to a stored message as Messages addresses it ("p:0/", "bp:",
// the bare Messages ID or "p:1/"), lands on that message's document as exactly one reactions entry (from, type, the
// emoji for the emoji kind, and the tapback's sent time) with a new updatedAt; the other message is left as it was, no
// document is the tapback, and the next text still syncs (TS004). The Mac is a fixture (sync-call-record's TSM004
// setup, with the safety poll lengthened beyond the scenario); the cloud copy is read as an administrator. In a group,
// a tapback synced with its text, a changed tapback, a second person's tapback and a taken-back tapback leave one entry
// per person on the text, each change with a new updatedAt, and the chat is never rewritten for them (TS005). On an
// older macOS whose chat.db lacks the emoji, edit and unsend columns, a text still syncs and a love tapback still lands
// (TS004).
import { expect, test } from 'vitest';
import {
  cloudCopy,
  fieldsOf,
  JANE,
  storedMatching,
  syncedWithinBudget,
  type TapbackKind,
  type TapbackReference,
} from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the two texts, the tapback and the next text within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;
const TRAILHEAD = 'Trailhead at 8?';
const SOUNDS_GOOD = 'Sounds good';
const BOB = 'bob@example.com';
// An older macOS's message table, without the columns F006 reads for emoji tapbacks, edits and unsends.
const OLDER_MACOS_MISSING_COLUMNS = ['associated_message_emoji', 'date_edited', 'date_retracted'];

// @TS004's Examples: who sends the tapback (the other person, or the owner from their iPhone), its kind, the text it
// reacts to, how it addresses that text, and the entry it leaves: from, type and emoji (none but for the emoji kind).
const TAPBACKS: { fromMe: boolean; kind: TapbackKind; target: string; reference: TapbackReference; from: string; emoji?: string }[] = [
  { fromMe: false, kind: 'love', target: SOUNDS_GOOD, reference: 'p:0/', from: JANE },
  { fromMe: false, kind: 'like', target: SOUNDS_GOOD, reference: 'bp:', from: JANE },
  { fromMe: false, kind: 'dislike', target: SOUNDS_GOOD, reference: '', from: JANE },
  { fromMe: false, kind: 'laugh', target: SOUNDS_GOOD, reference: 'p:1/', from: JANE },
  { fromMe: false, kind: 'emphasize', target: SOUNDS_GOOD, reference: 'p:0/', from: JANE },
  { fromMe: false, kind: 'question', target: SOUNDS_GOOD, reference: 'p:0/', from: JANE },
  { fromMe: false, kind: 'emoji', target: SOUNDS_GOOD, reference: 'p:0/', from: JANE, emoji: '🎉' },
  { fromMe: true, kind: 'love', target: TRAILHEAD, reference: 'p:0/', from: 'me' },
];

test.each(TAPBACKS)(
  'a $kind tapback addressed as "$reference" shows on "$target" as one "$kind" from $from @TS004 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ fromMe, kind, target, reference, from, emoji }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And "+15551234567" texted the owner "Trailhead at 8?" and the owner replied "Sounds good" from the owner's
      // iPhone, both in the cloud copy with no reactions.
      const trailhead = mac.messages.write(jane, { text: TRAILHEAD });
      const soundsGood = mac.messages.write(jane, { text: SOUNDS_GOOD, fromMe: true });
      await syncedWithinBudget('messages', trailhead.guid, trailhead.writtenAtMs);
      await syncedWithinBudget('messages', soundsGood.guid, soundsGood.writtenAtMs);
      const before = await cloudCopy('messages');
      for (const { guid } of [trailhead, soundsGood]) expect(before.get(guid)?.['reactions'] ?? []).toEqual([]);
      const [reactedTo, other] = target === SOUNDS_GOOD ? [soundsGood, trailhead] : [trailhead, soundsGood];

      // When the sender reacts to the target with a tapback of this kind, addressed with this reference.
      const tapback = mac.messages.tapback(jane, JANE, reactedTo, { quoting: target, kind, reference, emoji, fromMe });
      // Then within 5 seconds the target in the cloud copy has a new updatedAt and reactions holding exactly one entry:
      // from the sender, of this type, with the emoji only for the emoji kind, at the tapback's sent time to the
      // millisecond.
      const entry = { from, type: kind, ...(emoji === undefined ? {} : { emoji }), at: new Date(tapback.sentAtMs) };
      const reacted = await storedMatching(reactedTo.guid, { reactions: [entry] }, tapback.writtenAtMs, { before: before.get(reactedTo.guid) });
      expect(reacted['reactions']).toEqual([entry]);

      // And the other text still has no reactions and the same updatedAt as before.
      const messages = await cloudCopy('messages');
      expect(messages.get(other.guid)?.['reactions'] ?? []).toEqual([]);
      expect(messages.get(other.guid)?.['updatedAt']).toEqual(before.get(other.guid)?.['updatedAt']);
      // And the cloud copy holds exactly 2 messages, and none of them is the tapback.
      expect([...messages.keys()].sort()).toEqual([trailhead.guid, soundsGood.guid].sort());

      // And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds.
      const next = mac.messages.write(jane, { text: 'On my way' });
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
    });
  },
);

test('on an older macOS chat.db without the emoji, edit and unsend columns, a text still syncs and a love tapback still lands @TS004', { timeout: TEST_TIMEOUT_MS }, async () => {
  await withRecordedLinkedApp(
    async ({ mac, jane }) => {
      // When "+15551234567" texts the owner, the text reaches the cloud copy within 5 seconds.
      const trailhead = mac.messages.write(jane, { text: TRAILHEAD });
      await syncedWithinBudget('messages', trailhead.guid, trailhead.writtenAtMs);

      // And when "+15551234567" loves it, the text holds that one love within 5 seconds.
      const tapback = mac.messages.tapback(jane, JANE, trailhead, { quoting: TRAILHEAD });
      const loved = { from: JANE, type: 'love', at: new Date(tapback.sentAtMs) };
      const reacted = await storedMatching(trailhead.guid, { reactions: [loved] }, tapback.writtenAtMs);
      expect(reacted['reactions']).toEqual([loved]);
    },
    {},
    { missingColumns: OLDER_MACOS_MISSING_COLUMNS },
  );
});

test('in a group, a tapback synced with its text, a changed tapback, a second tapback and a taken-back tapback leave one entry per person @TS005 @happyPath', { timeout: TEST_TIMEOUT_MS }, async () => {
  // Given the bridge is running on the emulator suite behind its public address.
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ mac }) => {
    // And the Mac's Messages database holds an iMessage group chat named "Hiking Crew" with "+15551234567" and
    // "bob@example.com".
    const group = mac.messages.groupChat([JANE, BOB], 'iMessage', 'Hiking Crew');

    // When, in one transaction, "bob@example.com" texts "Trailhead at 8?" in "Hiking Crew" and "+15551234567" loves it,
    // so the app's watch sees both rows in one sync pass.
    const [trailhead, love] = mac.messages.transaction(() => {
      const text = mac.messages.write(group, { text: TRAILHEAD, from: BOB });
      return [text, mac.messages.tapback(group, JANE, text, { quoting: TRAILHEAD })] as const;
    });
    // Then within 5 seconds the cloud copy holds "Trailhead at 8?" with reactions holding exactly the love.
    const loveEntry = { from: JANE, type: 'love', at: new Date(love.sentAtMs) };
    const first = await storedMatching(trailhead.guid, { text: TRAILHEAD, senderHandle: BOB, reactions: [loveEntry] }, trailhead.writtenAtMs);
    expect(first['reactions']).toEqual([loveEntry]);
    // And the cloud copy holds exactly 1 message.
    expect([...(await cloudCopy('messages')).keys()]).toEqual([trailhead.guid]);
    // And the test notes the chat in the cloud copy as it is now.
    const noted = (await cloudCopy('chats')).get(group.guid);
    expect(noted).toBeDefined();

    // When "+15551234567" laughs at it, then within 5 seconds its reactions hold exactly that laugh.
    const laugh = mac.messages.tapback(group, JANE, trailhead, { quoting: TRAILHEAD, kind: 'laugh' });
    const laughEntry = { from: JANE, type: 'laugh', at: new Date(laugh.sentAtMs) };
    const laughed = await storedMatching(trailhead.guid, { reactions: [laughEntry] }, laugh.writtenAtMs, { before: first });
    expect(laughed['reactions']).toEqual([laughEntry]);

    // When the owner likes it from the Mac, then within 5 seconds its reactions hold the laugh and the like, in any
    // order.
    const like = mac.messages.tapback(group, JANE, trailhead, { quoting: TRAILHEAD, kind: 'like', fromMe: true });
    const likeEntry = { from: 'me', type: 'like', at: new Date(like.sentAtMs) };
    const liked = await storedMatching(trailhead.guid, { reactions: expect.arrayContaining([laughEntry, likeEntry]) }, like.writtenAtMs, { before: laughed });
    expect(liked['reactions']).toHaveLength(2);
    expect(liked['reactions']).toEqual(expect.arrayContaining([laughEntry, likeEntry]));

    // When "+15551234567" takes back the laugh, then within 5 seconds its reactions hold exactly the like.
    const takenBack = mac.messages.tapback(group, JANE, trailhead, { quoting: TRAILHEAD, kind: 'laugh', removed: true });
    const last = await storedMatching(trailhead.guid, { reactions: [likeEntry] }, takenBack.writtenAtMs, { before: liked });
    expect(last['reactions']).toEqual([likeEntry]);

    // And its updatedAt moved with each of the three changes (each wait above), and its text, sentAt and senderHandle
    // are unchanged.
    const unchanged = ['text', 'sentAt', 'senderHandle'];
    expect(fieldsOf(last, unchanged)).toEqual(fieldsOf(first, unchanged));
    // And the cloud copy holds exactly 1 message, and none of the tapbacks is a message.
    expect([...(await cloudCopy('messages')).keys()]).toEqual([trailhead.guid]);
    // And the chat in the cloud copy is exactly as the test noted it, its lastMessageAt and syncedAt included.
    expect((await cloudCopy('chats')).get(group.guid)).toEqual(noted);
  });
});
