// F005 TSM004: texts that arrive while the Mac sleeps, the app is not running, the Mac has no network or the bridge
// stops answering all reach the cloud copy once it resumes or recovers, in order, with no gap and no duplicate. The
// Mac is a fixture (sync-support's withMacFixture); the Mac's sleep and wake are a stand-in for the system's power
// notices; the outages are F003's stand-in in front of the bridge (switchableBridge), covering every call. The safety
// poll is lengthened beyond the scenario, so only the wake, the relaunch, the file watch, becoming Linked or a retry
// can start the catch-up. The app's sync calls are read from the stand-in's record of each (sync-call-record). The
// cloud copy is read as an administrator.
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import type { MessageSyncPaths } from '../src/sync.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  caughtUp,
  clearCloudCopy,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  GROUP_MEMBER,
  JANE,
  linkOwner,
  OUTAGE_RETRY_MS,
  snapshotsWithAGap,
  switchableBridge,
  SYNC_PUSHED_PREFIX,
  syncedWithinBudget,
  watchCloudCopy,
  withLaunchedApp,
  withMacFixture,
  withRestartedApp,
  type FixtureChat,
  type FixtureMessages,
  type LaunchedApp,
  type SwitchableBridge,
  type TestKeychain,
  type WrittenMessage,
} from './support.js';
import { POLL_BEYOND_SCENARIO_MS, withRecordedLinkedApp, type SyncCall } from './sync-call-record.js';

const TEXT_COUNT = 450;
// One text in this many gets a tapback, written right after it.
const TAPBACK_EVERY = 10;
// How long the test lets the paused app sit with the new rows: longer than the watch's debounce and a sync call.
const PAUSED_CHECK_MS = 2_000;
// From the resume, every text written meanwhile is in the cloud copy within this long.
const CATCH_UP_BUDGET_MS = 15_000;
// The texts that arrive during an outage, how long the test waits before checking none of them is in the cloud copy,
// and how soon after the recovery every one of them is.
const OUTAGE_TEXT_COUNT = 50;
const OUTAGE_CHECK_MS = 5_000;
const OUTAGE_CATCH_UP_BUDGET_MS = 30_000;
// Linking, the outage check, the catch-up budget and the text after it, with room to spare.
const OUTAGE_TEST_TIMEOUT_MS = 60_000;
// The bridge takes at most this many messages per sync call.
const MAX_MESSAGES_PER_CALL = 200;
// The bridge's line for a sync call, with its message count.
const SYNC_PUSHED_LINE = new RegExp(`${SYNC_PUSHED_PREFIX} messages=(\\d+) `);
// @TS013's backlog: this many long texts of this many bytes each, then this many short texts; from the restart, all of
// them are in the cloud copy within this long, in calls whose bodies are at most this many bytes (1 MiB).
const LONG_TEXT_COUNT = 200;
const LONG_TEXT_BYTES = 70_000;
const SHORT_TEXT_COUNT = 20;
const BACKLOG_BUDGET_MS = 60_000;
const MAX_CALL_BODY_BYTES = 1_048_576;
// Linking, writing the backlog and its catch-up budget, with room to spare.
const BACKLOG_TEST_TIMEOUT_MS = 120_000;

/** The app as linked for a row, its keychain, its launch options, and the stand-in for the system's power notices. */
type Paused = { launched: LaunchedApp; keychain: TestKeychain; options: { messageSync: MessageSyncPaths }; power: EventEmitter };
/** The row's steps: what runs while the app is paused, and what runs once it resumes (given when it resumed). */
type PauseSteps = { whilePaused(): Promise<void>; resumed(resumedAtMs: number): Promise<void> };
/** The texts written during the pause, in order, the tapbacks among them, and each chat's newest text (by chat ID). */
type PauseWrites = { texts: WrittenMessage[]; tapbacks: WrittenMessage[]; newest: Map<string, WrittenMessage> };
/** @TS013's backlog as written, in order, and each long text's text (by Messages ID). */
type Backlog = { texts: WrittenMessage[]; longTexts: Map<string, string> };

// The Mac sleeps: the app gets the system suspend notice, and wakes with the resume notice.
async function sleepAndWake({ power }: Paused, { whilePaused, resumed }: PauseSteps): Promise<void> {
  power.emit('suspend');
  await whilePaused();
  const resumedAtMs = Date.now();
  power.emit('resume');
  await resumed(resumedAtMs);
}

// The app's main process is stopped, and started again on the same keychain and Mac.
async function stopAndStart({ launched, keychain, options }: Omit<Paused, 'power'>, { whilePaused, resumed }: PauseSteps): Promise<void> {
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
      const crew = mac.messages.groupChat([JANE, GROUP_MEMBER], 'iMessage', 'Hiking Crew');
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
                const messages = await caughtUp(reader, texts, resumedAtMs, CATCH_UP_BUDGET_MS);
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

// @TS012's Examples: F003's stand-ins, covering every call, and their recovery.
const OUTAGES = [
  {
    outage: 'the Mac has no network',
    recovery: 'the network returns',
    fail: (bridge: SwitchableBridge) => bridge.dropNetwork(),
    recover: (bridge: SwitchableBridge) => bridge.restoreNetwork(),
  },
  {
    outage: 'the bridge stops answering',
    recovery: 'the bridge answers again',
    fail: (bridge: SwitchableBridge) => bridge.stopAnswering(),
    recover: (bridge: SwitchableBridge) => bridge.answerAgain(),
  },
];

test.each(OUTAGES)(
  'texts that arrive while $outage all reach the cloud copy in order once $recovery, with no gap and no duplicate @TS012 @errorPath',
  { timeout: OUTAGE_TEST_TIMEOUT_MS },
  async ({ fail, recover }) => {
    // Given the bridge on the emulator suite behind its public address (through the test's stand-in), with an empty cloud copy.
    await clearCloudCopy();
    const bridge = await switchableBridge();
    await withMacFixture(async (mac) => {
      // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
      const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
      const options = {
        messageSync: { ...mac.appOptions.messageSync, pollMs: POLL_BEYOND_SCENARIO_MS },
        fetch: bridge.fetch,
        isOnline: bridge.isOnline,
        retryDelayMs: OUTAGE_RETRY_MS,
      };
      // And the app is linked as the owner.
      await withLaunchedApp(async (launched) => {
        await linkOwner(launched);
        // And "+15551234567" texted the owner "Before the outage", which is in the cloud copy.
        const before = mac.messages.write(jane, { text: 'Before the outage' });
        const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
        // And a test reader is watching the cloud copy.
        const reader = await watchCloudCopy();
        try {
          // When <outage>.
          fail(bridge);
          // And 50 texts arrive in that chat.
          const texts = Array.from({ length: OUTAGE_TEXT_COUNT }, (_, index) =>
            mac.messages.write(jane, { text: `Outage text ${index + 1}` }),
          );
          // Then after 5 seconds none of the 50 texts is in the cloud copy.
          await delay(OUTAGE_CHECK_MS);
          expect([...(await cloudCopy('messages')).keys()]).toEqual([before.guid]);

          // When <recovery>.
          const recoveredAtMs = Date.now();
          recover(bridge);
          // Then within 30 seconds the cloud copy holds every one of the 50 texts, each exactly once under its Messages ID.
          const messages = await caughtUp(reader, texts, recoveredAtMs, OUTAGE_CATCH_UP_BUDGET_MS);
          expect([...messages.keys()].sort()).toEqual([before, ...texts].map(({ guid }) => guid).sort());
          expect(texts.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
          // And the test reader never saw a text appear before every earlier-written text was present.
          expect(snapshotsWithAGap(reader, [before, ...texts])).toEqual([]);
          // And "Before the outage" is still stored exactly once, with the same updatedAt as before the outage.
          expect(reader.added.get(before.guid)).toBe(1);
          expect(messages.get(before.guid)?.['updatedAt']).toEqual(beforeStored['updatedAt']);

          // When "+15551234567" texts the owner "After the outage".
          const after = mac.messages.write(jane, { text: 'After the outage' });
          // Then within 5 seconds the cloud copy holds "After the outage", and the cloud copy holds exactly 52 messages.
          await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
          expect((await cloudCopy('messages')).size).toBe(OUTAGE_TEXT_COUNT + 2);
        } finally {
          await reader.close();
        }
      }, options);
    });
  },
);

test(
  'a backlog of 200 texts of 70,000 bytes each reaches the cloud copy whole, in calls that each stay within the size limit @TS013 @edgePath',
  { timeout: BACKLOG_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge on the emulator suite behind its public address (through the test's stand-in, which records the
    // app's sync calls), with an empty cloud copy.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, launched, keychain, options }) => {
      // And a test reader is watching the cloud copy.
      const reader = await watchCloudCopy();
      let backlog: Backlog = { texts: [], longTexts: new Map() };
      try {
        // When the app's main process is stopped.
        await stopAndStart(
          { launched, keychain, options },
          {
            // And 200 texts of 70,000 bytes of text each arrive in that chat, then 20 short texts.
            whilePaused: () => {
              backlog = writeBacklog(mac.messages, jane);
              return Promise.resolve();
            },
            // And the app's main process is started again.
            resumed: async (resumedAtMs) => {
              const { texts, longTexts } = backlog;
              // Then within 60 seconds the cloud copy holds all 220 texts, each exactly once under its Messages ID.
              const messages = await caughtUp(reader, texts, resumedAtMs, BACKLOG_BUDGET_MS);
              expect([...messages.keys()].sort()).toEqual(texts.map(({ guid }) => guid).sort());
              expect(texts.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
              // And each of the 200 long texts has all 70,000 bytes, exactly as written.
              const altered = [...longTexts].filter(([guid, text]) => messages.get(guid)?.['text'] !== text);
              expect(altered.map(([guid]) => guid)).toEqual([]);
              // And the test reader never saw a text appear before every earlier-written text was present.
              expect(snapshotsWithAGap(reader, texts)).toEqual([]);
              // And every one of the app's sync calls had a body of at most 1 MiB (1,048,576 bytes), carried at most
              // 200 messages and was answered with a success (and between them they carried every text).
              const outside = syncCalls.calls.filter(overLimitOrFailed);
              expect(outside.map(({ bytes, rowids, status }) => ({ bytes, messages: rowids.length, status }))).toEqual([]);
              expect(new Set(syncCalls.calls.flatMap(({ rowids }) => rowids))).toEqual(new Set(texts.map(({ rowid }) => rowid)));
            },
          },
        );
      } finally {
        await reader.close();
      }
    });
  },
);

// @TS013's backlog in this chat: the long texts, each its own run of LONG_TEXT_BYTES ASCII bytes, then the short ones.
function writeBacklog(messages: FixtureMessages, chat: FixtureChat): Backlog {
  const longTexts = new Map<string, string>();
  const long = Array.from({ length: LONG_TEXT_COUNT }, (_, index) => {
    const text = `Long text ${index + 1} `.padEnd(LONG_TEXT_BYTES, String.fromCharCode(97 + (index % 26)));
    const written = messages.write(chat, { text });
    longTexts.set(written.guid, text);
    return written;
  });
  const short = Array.from({ length: SHORT_TEXT_COUNT }, (_, index) => messages.write(chat, { text: `Short text ${index + 1}` }));
  return { texts: [...long, ...short], longTexts };
}

// A sync call over the bridge's limits (body bytes or messages), or one not answered with a success.
function overLimitOrFailed({ bytes, rowids, status }: SyncCall): boolean {
  return bytes > MAX_CALL_BODY_BYTES || rowids.length > MAX_MESSAGES_PER_CALL || status === undefined || status < 200 || status >= 300;
}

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

// The message count of each sync call in the bridge's log since the offset, once they add up to the expected total.
function pushedPerCall(logOffset: number, total: number): Promise<number[]> {
  return bridgeLogLinesWithin(logOffset, (lines) => {
    const counts = lines.flatMap((line) => SYNC_PUSHED_LINE.exec(line)?.slice(1).map(Number) ?? []);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(total);
    return counts;
  });
}
