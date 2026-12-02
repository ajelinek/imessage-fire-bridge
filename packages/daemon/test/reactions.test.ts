// F006 TSM002, tapbacks show on the message they react to: a tapback of any kind (the emoji kind with its emoji), from
// the other person or from the owner's iPhone, addressed to a stored message as Messages addresses it ("p:0/", "bp:",
// the bare Messages ID or "p:1/"), lands on that message's document as exactly one reactions entry (from, type, the
// emoji for the emoji kind, and the tapback's sent time) with a new updatedAt; the other message is left as it was, no
// document is the tapback, and the next text still syncs (TS004). The Mac is a fixture (sync-call-record's TSM004
// setup, with the safety poll lengthened beyond the scenario); the cloud copy is read as an administrator. In a group,
// a tapback synced with its text, a changed tapback, a second person's tapback and a taken-back tapback leave one entry
// per person on the text, each change with a new updatedAt, and the chat is never rewritten for them (TS005). On an
// older macOS whose chat.db lacks the emoji, edit and unsend columns, a text still syncs and a love tapback still lands
// (TS004). A laugh and its take-back synced in one pass replace a stored love and then remove it, and a replay of that
// pass (the app restarted with its watermark set back, or its last sync call sent again) writes nothing (TS011). A
// take-back that matches no stored tapback (another kind, another emoji, another sender's, or none at all) writes
// nothing, and the next text still syncs (TS012). A tapback the bridge would refuse (an emoji over its limit, or a
// Messages ID with "/") is left out and counted by ROWID range in the app's log, names nothing of itself in either log,
// and the next text still syncs (TS013).
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { MAX_EMOJI_LENGTH } from '../../function/src/api-contract.js';
import { runsFoundIn, sentinel, SENTINEL_RUN } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  fieldsOf,
  JANE,
  LOG_WAIT_MS,
  storedMatching,
  syncedWithinBudget,
  type TapbackKind,
  type TapbackReference,
  type WrittenMessage,
} from './support.js';
import {
  appTestCredential,
  REPLAY_BUDGET_MS,
  resendLastSyncCall,
  rewindWatermark,
  stopAndStart,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
  type SyncCredential,
} from './sync-call-record.js';

// Linking, the two texts, the tapback and the next text within their budgets, with room to spare.
const TEST_TIMEOUT_MS = 30_000;
const TRAILHEAD = 'Trailhead at 8?';
const SOUNDS_GOOD = 'Sounds good';
const BOB = 'bob@example.com';
// An older macOS's message table, without the columns F006 reads for emoji tapbacks, edits and unsends.
const OLDER_MACOS_MISSING_COLUMNS = ['associated_message_emoji', 'date_edited', 'date_retracted'];
// How long after a replay the test looks again at "Sounds good".
const REPLAY_SETTLE_MS = 10_000;
// Linking, the texts and tapbacks, TS011's restart or resent call, its 10-second wait and the next text, with room to
// spare.
const REPLAY_TEST_TIMEOUT_MS = 60_000;

/** The laugh and its take-back on "Sounds good", as written in one transaction. */
type TakenBackLaugh = { laugh: WrittenMessage; takeBack: WrittenMessage };
/** The setup a TS011 replay runs with: the recorded linked app, its test credential, and the laugh and its take-back. */
type Replayed = RecordedLinkedApp & TakenBackLaugh & { credential: SyncCredential };
/** One row of @TS011's examples: the replay, run once "Sounds good" is recorded, then the row's following steps. */
type Replay = { replay: string; run: (replayed: Replayed, following: () => Promise<void>) => Promise<void> };

/** A tapback's entry in a message's reactions in the cloud copy: from, type, the emoji only for the emoji kind, and the
 * tapback's sent time. */
function storedEntry(from: string, kind: TapbackKind, emoji: string | undefined, sentAtMs: number) {
  return { from, type: kind, ...(emoji === undefined ? {} : { emoji }), at: new Date(sentAtMs) };
}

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
      const entry = storedEntry(from, kind, emoji, tapback.sentAtMs);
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

// How many reactions a sync call's body carries.
function reactionCount({ body }: SyncCall): number {
  return (JSON.parse(body) as { reactions?: unknown[] }).reactions?.length ?? 0;
}

// The app's main process stops, its watermark file is set back to before the laugh, and it is started again: its pass
// sends the laugh and its take-back once more.
async function restartFromBeforeLaugh({ launched, keychain, options, syncCalls, laugh, takeBack }: Replayed, following: () => Promise<void>): Promise<void> {
  const callsBefore = syncCalls.calls.length;
  await stopAndStart(
    { launched, keychain, options },
    {
      async whilePaused() {
        rewindWatermark(options, { expected: takeBack.rowid, to: laugh.rowid - 1 });
      },
      async resumed() {
        const replayed = (): number[] => syncCalls.calls.slice(callsBefore).filter(({ status }) => status === 200).map(reactionCount);
        await vi.waitFor(() => expect(replayed()).toContain(2), { timeout: REPLAY_BUDGET_MS, interval: CLOUD_COPY_POLL_MS });
        await following();
      },
    },
  );
}

// The body of the app's last sync call (the one that carried the laugh and its take-back) is sent again, unchanged,
// with the app's test token.
async function resendLastCall({ syncCalls, credential }: Replayed, following: () => Promise<void>): Promise<void> {
  await resendLastSyncCall(syncCalls, credential);
  await following();
}

// @TS011's Examples.
const REPLAYS: Replay[] = [
  {
    replay: "the app's main process is restarted with its watermark set back to before the laugh, as if it stopped after the bridge stored it but before it saved the watermark",
    run: restartFromBeforeLaugh,
  },
  { replay: "the app's last sync call's body is sent to the bridge again, unchanged, with the app's test token", run: resendLastCall },
];

test.each(REPLAYS)(
  'a tapback and its take-back stored once leave the text exactly as it was when $replay @TS011 @edgePath',
  { timeout: REPLAY_TEST_TIMEOUT_MS },
  async ({ run }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async (setup) => {
      const { mac, jane, keychain, syncCalls } = setup;
      // The app's test credential, minted while the app's access token from the sign-in is still live.
      const credential = await appTestCredential(keychain);
      // And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy.
      const soundsGood = mac.messages.write(jane, { text: SOUNDS_GOOD, fromMe: true });
      await syncedWithinBudget('messages', soundsGood.guid, soundsGood.writtenAtMs);
      // And "+15551234567" loves "Sounds good" with a tapback, which is in its reactions in the cloud copy.
      const love = mac.messages.tapback(jane, JANE, soundsGood, { quoting: SOUNDS_GOOD });
      const loved = await storedMatching(soundsGood.guid, { reactions: [{ from: JANE, type: 'love', at: new Date(love.sentAtMs) }] }, love.writtenAtMs);

      // When, in one transaction, "+15551234567" laughs at "Sounds good" with a tapback and then takes back the laugh,
      // so the app's watch sees both rows in one sync pass.
      const [laugh, takeBack] = mac.messages.transaction(
        () =>
          [
            mac.messages.tapback(jane, JANE, soundsGood, { quoting: SOUNDS_GOOD, kind: 'laugh' }),
            mac.messages.tapback(jane, JANE, soundsGood, { quoting: SOUNDS_GOOD, kind: 'laugh', removed: true }),
          ] as const,
      );
      // Then within 5 seconds "Sounds good" in the cloud copy has no reactions and a new updatedAt.
      await storedMatching(soundsGood.guid, { reactions: [] }, laugh.writtenAtMs, { before: loved });
      // The app's last sync call carried the laugh and its take-back together: both rows were synced in one pass.
      const pass = syncCalls.calls.at(-1);
      expect(pass && reactionCount(pass)).toBe(2);
      // And the test records every field of "Sounds good".
      const recorded = (await cloudCopy('messages')).get(soundsGood.guid);
      expect(recorded?.['reactions']).toEqual([]);

      // When <replay>.
      await run({ ...setup, credential, laugh, takeBack }, async () => {
        // Then 10 seconds later "Sounds good" has every field as recorded, updatedAt included.
        await delay(REPLAY_SETTLE_MS);
        const messages = await cloudCopy('messages');
        expect(messages.get(soundsGood.guid)).toEqual(recorded);
        // And the cloud copy holds exactly 1 message, and no tapback is a message.
        expect([...messages.keys()]).toEqual([soundsGood.guid]);

        // When "+15551234567" texts the owner "Next".
        const next = mac.messages.write(jane, { text: 'Next' });
        // Then within 5 seconds the cloud copy holds "Next", and "Sounds good" still has every field as recorded.
        await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
        expect((await cloudCopy('messages')).get(soundsGood.guid)).toEqual(recorded);
      });
    });
  },
);

/** A tapback on "Sounds good" in the cloud copy before a @TS012 take-back: its sender, kind, emoji and fromMe. */
type StoredTapback = { from: string; kind: TapbackKind; emoji?: string; fromMe?: boolean };
/** One row of @TS012's examples: the take-back, and the tapback stored before it (none for no reactions). */
type UnmatchedTakeBack = { removal: string; before: string; takeBack: { kind: TapbackKind; emoji?: string }; stored?: StoredTapback };

// @TS012's Examples.
const UNMATCHED_TAKE_BACKS: UnmatchedTakeBack[] = [
  {
    removal: 'a laugh',
    before: '"+15551234567" loves "Sounds good" with a tapback',
    takeBack: { kind: 'laugh' },
    stored: { from: JANE, kind: 'love' },
  },
  {
    removal: 'an emoji tapback "👍"',
    before: '"+15551234567" emojis "Sounds good" with a tapback with the emoji "🎉"',
    takeBack: { kind: 'emoji', emoji: '👍' },
    stored: { from: JANE, kind: 'emoji', emoji: '🎉' },
  },
  {
    removal: 'a love',
    before: 'the owner loves "Sounds good" with a tapback from the Mac',
    takeBack: { kind: 'love' },
    stored: { from: 'me', kind: 'love', fromMe: true },
  },
  { removal: 'a love', before: '"Sounds good" is in the cloud copy with no reactions', takeBack: { kind: 'love' } },
];

test.each(UNMATCHED_TAKE_BACKS)(
  'taking back $removal that matches no stored tapback writes nothing, and sync carries on, when $before @TS012 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ takeBack, stored }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy.
      const soundsGood = mac.messages.write(jane, { text: SOUNDS_GOOD, fromMe: true });
      const { document: synced } = await syncedWithinBudget('messages', soundsGood.guid, soundsGood.writtenAtMs);
      if (stored === undefined) {
        // And "Sounds good" is in the cloud copy with no reactions.
        expect(synced['reactions']).toBeUndefined();
      } else {
        // And this tapback on "Sounds good" is in its reactions in the cloud copy.
        const { from, kind, emoji, fromMe } = stored;
        const tapback = mac.messages.tapback(jane, JANE, soundsGood, { quoting: SOUNDS_GOOD, kind, emoji, fromMe });
        const entry = storedEntry(from, kind, emoji, tapback.sentAtMs);
        await storedMatching(soundsGood.guid, { reactions: [entry] }, tapback.writtenAtMs, { before: synced });
      }
      // And the test records every field of "Sounds good".
      const recorded = (await cloudCopy('messages')).get(soundsGood.guid);

      // When "+15551234567" takes back <removal> on "Sounds good".
      mac.messages.tapback(jane, JANE, soundsGood, { quoting: SOUNDS_GOOD, ...takeBack, removed: true });
      // And "+15551234567" then texts the owner "Next".
      const next = mac.messages.write(jane, { text: 'Next' });
      // Then within 5 seconds the cloud copy holds "Next".
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
      // And "Sounds good" has every field as recorded, its reactions and updatedAt included.
      const messages = await cloudCopy('messages');
      expect(messages.get(soundsGood.guid)).toEqual(recorded);
      // And the cloud copy holds exactly 2 messages.
      expect([...messages.keys()].sort()).toEqual([soundsGood.guid, next.guid].sort());
    });
  },
);

// The app's line counting a chunk's tapbacks beyond the bridge's limits, with the chunk's ROWID range.
const SKIPPED_TAPBACK_LINE = /^message sync skipped 1 tapback beyond the bridge's limits in rows (\d+)-(\d+)$/;

/** One row of @TS013's examples: the tapback the bridge would refuse, made of this sentinel, on "Sounds good". */
type RefusedTapback = { problem: string; secret: () => string; reacting: (soundsGood: WrittenMessage, secret: string) => { target: WrittenMessage; kind: TapbackKind; emoji?: string } };

// @TS013's Examples. The bridge's emoji limit counts UTF-16 code units (api-contract.ts), one per sentinel character.
const REFUSED_TAPBACKS: RefusedTapback[] = [
  {
    problem: "whose emoji is longer than the bridge's limit",
    secret: () => (sentinel() + sentinel()).slice(0, MAX_EMOJI_LENGTH + 1),
    reacting: (soundsGood, emoji) => ({ target: soundsGood, kind: 'emoji', emoji }),
  },
  {
    problem: 'addressed to a Messages ID the bridge would refuse',
    secret: () => `${sentinel()}/${sentinel()}`,
    reacting: (soundsGood, guid) => ({ target: { ...soundsGood, guid }, kind: 'love' }),
  },
];

test.each(REFUSED_TAPBACKS)(
  'a tapback $problem is left out and counted, and the texts after it still sync @TS013 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ secret: makeSecret, reacting }) => {
    const secret = makeSecret();
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched }) => {
      // And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy with no
      // reactions.
      const soundsGood = mac.messages.write(jane, { text: SOUNDS_GOOD, fromMe: true });
      const { document: synced } = await syncedWithinBudget('messages', soundsGood.guid, soundsGood.writtenAtMs);
      expect(synced['reactions']).toBeUndefined();
      // And the test records every field of "Sounds good".
      const recorded = (await cloudCopy('messages')).get(soundsGood.guid);
      const logOffset = await bridgeLogSize();
      const logsBefore = launched.logs.length;

      // When "+15551234567" <tapback>.
      const { target, kind, emoji } = reacting(soundsGood, secret);
      const tapback = mac.messages.tapback(jane, JANE, target, { quoting: SOUNDS_GOOD, kind, emoji });
      // And "+15551234567" then texts the owner "Next".
      const next = mac.messages.write(jane, { text: 'Next' });
      // Then within 5 seconds the cloud copy holds "Next".
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
      // And "Sounds good" has every field as recorded, with no reactions and the same updatedAt.
      const messages = await cloudCopy('messages');
      expect(messages.get(soundsGood.guid)).toEqual(recorded);
      // And the cloud copy holds exactly 2 messages, and none of them is the tapback.
      expect([...messages.keys()].sort()).toEqual([soundsGood.guid, next.guid].sort());

      // And the app's log holds a line counting 1 skipped tapback with its ROWID range.
      const ranges = await vi.waitFor(
        () => {
          const skipped = launched.logs.slice(logsBefore).flatMap((line) => {
            const match = SKIPPED_TAPBACK_LINE.exec(line);
            return match === null ? [] : [{ first: Number(match[1]), last: Number(match[2]) }];
          });
          expect(skipped).toHaveLength(1);
          return skipped;
        },
        { timeout: LOG_WAIT_MS },
      );
      expect(ranges.map(({ first, last }) => first <= tapback.rowid && tapback.rowid <= last)).toEqual([true]);

      // And neither the app's log nor the bridge's log contains any part of the sentinel (read once the bridge has
      // logged a sync call's request).
      const bridgeLog = await bridgeLogLinesWithin(logOffset, (lines) => {
        expect(lines).toContainEqual(expect.stringContaining('http POST /trpc'));
        return lines.join('\n');
      });
      for (const searched of [launched.logs.join('\n'), bridgeLog]) expect(runsFoundIn(searched, [secret], SENTINEL_RUN)).toEqual([]);
    });
  },
);
