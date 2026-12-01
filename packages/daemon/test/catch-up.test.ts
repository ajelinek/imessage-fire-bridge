// F005 TSM004: texts that arrive while the Mac sleeps or the app is not running all reach the cloud copy once it
// resumes, in order, with no gap and no duplicate. The Mac is a fixture (sync-support's withMacFixture); the Mac's
// sleep and wake are a stand-in for the system's power notices; the safety poll is lengthened beyond the scenario, so
// only the wake, the relaunch or the file watch can start the catch-up. The cloud copy is read as an administrator.
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import type { MessageSyncPaths } from '../src/sync.js';
import {
  bridgeLogSince,
  bridgeLogSize,
  clearCloudCopy,
  cloudCopy,
  linkOwner,
  syncedWithinBudget,
  watchCloudCopy,
  withLaunchedApp,
  withMacFixture,
  withRestartedApp,
  type CloudCopyReader,
  type FixtureChat,
  type FixtureMessages,
  type LaunchedApp,
  type TestKeychain,
  type WrittenMessage,
} from './support.js';

const JANE = '+15551234567';
const HIKER = '+15550001111';
const TEXT_COUNT = 450;
// One text in this many gets a tapback, written right after it.
const TAPBACK_EVERY = 10;
// The safety poll, lengthened beyond the scenario.
const POLL_BEYOND_SCENARIO_MS = 10 * 60 * 1_000;
// How long the test lets the paused app sit with the new rows: longer than the watch's debounce and a sync call.
const PAUSED_CHECK_MS = 2_000;
// From the resume, every text written meanwhile is in the cloud copy within this long.
const CATCH_UP_BUDGET_MS = 15_000;
// The bridge takes at most this many messages per sync call.
const MAX_MESSAGES_PER_CALL = 200;
// How long the test waits for the bridge's log to show every sync call.
const BRIDGE_LOG_WAIT_MS = 5_000;
// The bridge's line for a sync call; the emulator's log repeats the line's text within one log line.
const SYNC_PUSHED_LINE = /sync pushed: messages=(\d+) /;

/** The app as linked for a row, its keychain, its launch options, and the stand-in for the system's power notices. */
type Paused = { launched: LaunchedApp; keychain: TestKeychain; options: { messageSync: MessageSyncPaths }; power: EventEmitter };
/** The row's steps: what runs while the app is paused, and what runs once it resumes (given when it resumed). */
type PauseSteps = { whilePaused(): Promise<void>; resumed(resumedAtMs: number): Promise<void> };
/** The texts written during the pause, in order, the tapbacks among them, and each chat's newest text (by chat ID). */
type PauseWrites = { texts: WrittenMessage[]; tapbacks: WrittenMessage[]; newest: Map<string, WrittenMessage> };

// The Mac sleeps: the app gets the system suspend notice, and wakes with the resume notice.
async function sleepAndWake({ power }: Paused, { whilePaused, resumed }: PauseSteps): Promise<void> {
  power.emit('suspend');
  await whilePaused();
  const resumedAtMs = Date.now();
  power.emit('resume');
  await resumed(resumedAtMs);
}

// The app's main process is stopped, and started again on the same keychain and Mac.
async function stopAndStart({ launched, keychain, options }: Paused, { whilePaused, resumed }: PauseSteps): Promise<void> {
  await launched.app.stop();
  await whilePaused();
  await withRestartedApp(
    keychain,
    async (restarted) => {
      const resumedAtMs = Date.now();
      await restarted.app.start();
      await resumed(resumedAtMs);
    },
    options,
  );
}

// @TS006's Examples.
const PAUSES = [
  { pause: 'the Mac sleeps', resume: 'the Mac wakes', run: sleepAndWake },
  { pause: "the app's main process is stopped", resume: "the app's main process is started again", run: stopAndStart },
];

test.each(PAUSES)(
  'texts that arrive while $pause all reach the cloud copy in order once $resume, with no gap and no duplicate @TS006 @happyPath',
  async ({ run }) => {
    // Given the bridge on the emulator suite, with an empty cloud copy.
    await clearCloudCopy();
    await withMacFixture(async (mac) => {
      // And the Mac's Messages database holds a one-to-one iMessage chat with Jane and an iMessage group "Hiking Crew".
      const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
      const crew = mac.messages.groupChat([JANE, HIKER], 'iMessage', 'Hiking Crew');
      const power = new EventEmitter();
      const options = { messageSync: { ...mac.appOptions.messageSync, pollMs: POLL_BEYOND_SCENARIO_MS, power } };
      // And the app is linked as the owner.
      await withLaunchedApp(async (launched, keychain) => {
        await linkOwner(launched);
        const logOffset = await bridgeLogSize();
        // And Jane texted the owner "Before the pause", which is in the cloud copy.
        const before = mac.messages.write(jane, { text: 'Before the pause' });
        const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
        // And a test reader is watching the cloud copy.
        const reader = await watchCloudCopy();
        let writes: PauseWrites = { texts: [], tapbacks: [], newest: new Map() };
        try {
          // When <pause>.
          await run(
            { launched, keychain, options, power },
            {
              whilePaused: async () => {
                // And 450 texts arrive across both chats, alternating between them, including tapbacks on some of them.
                writes = writeTexts(mac.messages, [jane, crew]);
                // (The rows wait while the app is paused.)
                await delay(PAUSED_CHECK_MS);
                expect([...(await cloudCopy('messages')).keys()]).toEqual([before.guid]);
              },
              // And <resume>.
              resumed: async (resumedAtMs) => {
                const { texts, tapbacks, newest } = writes;
                // Then within 15 seconds the cloud copy holds every one of the 450 texts, each exactly once under its
                // Messages ID, and none of the tapbacks.
                const messages = await caughtUp(reader, texts, resumedAtMs);
                expect([...messages.keys()].sort()).toEqual([before, ...texts].map(({ guid }) => guid).sort());
                expect(tapbacks.filter(({ guid }) => messages.has(guid))).toEqual([]);
                expect(texts.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
                // And the test reader never saw a text appear before every earlier-written text was present.
                expect(snapshotsWithAGap(reader, [before, ...texts])).toEqual([]);
                // And "Before the pause" is still stored exactly once, with the same updatedAt as before the pause.
                expect(reader.added.get(before.guid)).toBe(1);
                expect(messages.get(before.guid)?.['updatedAt']).toEqual(beforeStored['updatedAt']);
                // And each chat's lastMessageAt is the sentAt of its own newest text.
                const chats = await cloudCopy('chats');
                for (const { guid } of [jane, crew]) {
                  expect(chats.get(guid)?.['lastMessageAt']).toEqual(new Date(newest.get(guid)?.sentAtMs ?? Number.NaN));
                }

                // When Jane texts the owner "After the pause".
                const after = mac.messages.write(jane, { text: 'After the pause' });
                // Then within 5 seconds the cloud copy holds "After the pause", and exactly 452 messages.
                await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
                expect((await cloudCopy('messages')).size).toBe(TEXT_COUNT + 2);
                // And the bridge's log shows each sync call carried at most 200 messages (every message pushed once).
                const pushed = await pushedPerCall(logOffset, TEXT_COUNT + 2);
                expect(pushed.filter((count) => count > MAX_MESSAGES_PER_CALL)).toEqual([]);
              },
            },
          );
        } finally {
          await reader.close();
        }
      }, options);
    });
  },
);

// The 450 texts, alternating between the chats, each from the chat's first member; every tenth gets a tapback.
function writeTexts(messages: FixtureMessages, chats: FixtureChat[]): PauseWrites {
  const texts: WrittenMessage[] = [];
  const tapbacks: WrittenMessage[] = [];
  const newest = new Map<string, WrittenMessage>();
  for (let index = 0; index < TEXT_COUNT; index += 1) {
    const chat = chats[index % chats.length] as FixtureChat;
    const from = chat.handles[0]?.id as string;
    const text = `Catch-up text ${index + 1}`;
    const written = messages.write(chat, { text });
    texts.push(written);
    newest.set(chat.guid, written);
    if (index % TAPBACK_EVERY === TAPBACK_EVERY - 1) tapbacks.push(messages.tapback(chat, from, written, text));
  }
  return { texts, tapbacks, newest };
}

// The cloud copy's messages once every one of these texts is there and the test reader has seen each of them, so its
// counts and snapshots are judged complete; fails if that is not within the catch-up budget.
function caughtUp(
  reader: CloudCopyReader,
  texts: WrittenMessage[],
  resumedAtMs: number,
): Promise<Map<string, Record<string, unknown>>> {
  return vi.waitFor(
    async () => {
      const messages = await cloudCopy('messages');
      expect(texts.filter(({ guid }) => !messages.has(guid) || !reader.added.has(guid)).length).toBe(0);
      return messages;
    },
    { timeout: Math.max(0, resumedAtMs + CATCH_UP_BUDGET_MS - Date.now()), interval: 250 },
  );
}

// The index of every snapshot the reader got in which some text was present while an earlier-written one was not.
function snapshotsWithAGap(reader: CloudCopyReader, written: WrittenMessage[]): number[] {
  const order = written.map(({ guid }) => guid);
  return reader.snapshots.flatMap((present, index) => {
    const seen = order.filter((guid) => present.has(guid));
    return seen.every((guid, position) => guid === order[position]) ? [] : [index];
  });
}

// The message count of each sync call in the bridge's log since the offset, once they add up to the expected total.
function pushedPerCall(logOffset: number, total: number): Promise<number[]> {
  return vi.waitFor(
    async () => {
      const lines = (await bridgeLogSince(logOffset)).split('\n');
      const counts = lines.flatMap((line) => SYNC_PUSHED_LINE.exec(line)?.slice(1).map(Number) ?? []);
      expect(counts.reduce((sum, count) => sum + count, 0)).toBe(total);
      return counts;
    },
    { timeout: BRIDGE_LOG_WAIT_MS, interval: 250 },
  );
}
