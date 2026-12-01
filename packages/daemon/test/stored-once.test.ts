// F005 TSM007, every text stored once and never removed: when a sync pass is replayed (the app restarted with its
// watermark set back, as if it stopped after the bridge stored the texts but before it saved the watermark) or the
// app's last sync call is sent to the bridge again, every stored text stays exactly as it was, updatedAt and fields
// added since included, even one deleted on the Mac since; the chat changes only in a later syncedAt; and the next
// text still arrives (TS021). A text Messages hasn't filed under a chat yet holds back the texts after it until its
// chat link is written, or until the app's wait for a chat link (shortened for the test) passes, when it is skipped and
// counted in the app's log (TS022). The Mac is a fixture (sync-call-record's TSM004 setup, with the safety poll
// lengthened beyond the scenario); the cloud copy is read and written as an administrator.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { API_VERSION } from '../../function/src/api-contract.js';
import { writeFirestoreDocument } from '../../function/test/support.js';
import {
  caughtUp,
  CLOUD_COPY_POLL_MS,
  cloudCopy,
  JANE,
  remainingBudgetMs,
  snapshotsWithAGap,
  SYNC_BUDGET_MS,
  syncedWithinBudget,
  watchCloudCopy,
  withRestartedApp,
  type CloudCopyReader,
  type SyncedDocument,
  type WrittenMessage,
} from './support.js';
import { appTestToken, sendSyncCall, withRecordedLinkedApp, type RecordedLinkedApp } from './sync-call-record.js';

/** The three texts as written, in order: "One", "Two" and "Three". */
type Texts = [one: WrittenMessage, two: WrittenMessage, three: WrittenMessage];
/** One row of @TS021's examples: the replay, run once the cloud copy is recorded, then the row's following steps. */
type Replay = { replay: string; run: (setup: RecordedLinkedApp & { appToken: string }, texts: Texts, following: () => Promise<void>) => Promise<void> };
/** "Unfiled" (written with no chat link yet) and "Filed", as written. */
type Unfiled = { unfiled: WrittenMessage; filed: WrittenMessage };
/** One row of @TS022's examples: the resolution, run once both texts are held back, and its Thens. */
type Resolution = { resolution: string; run: (setup: RecordedLinkedApp, texts: Unfiled, reader: CloudCopyReader) => Promise<void> };

// The app's watermark file in its data folder (sync.ts): the bridge it belongs to and the last ROWID the bridge confirmed.
const WATERMARK_FILE = 'message-sync.json';
// The restarted app has signed in again and replayed its pass within this long.
const REPLAY_BUDGET_MS = 15_000;
// Linking and either scenario's steps (TS021's restart and replayed pass; TS022's 5-second hold and chat-link wait), with room to spare.
const TEST_TIMEOUT_MS = 60_000;
// The fields the test adds to "Two" as an administrator, as Firestore REST values, and as the cloud copy reads them.
const ADDED_FIELDS = {
  reactions: { arrayValue: { values: [{ mapValue: { fields: { type: { stringValue: 'love' }, handle: { stringValue: JANE } } } }] } },
  attachments: { arrayValue: { values: [{ mapValue: { fields: { mimeType: { stringValue: 'image/jpeg' }, bytes: { integerValue: '2048' } } } }] } },
};
const ADDED_VALUES = { reactions: [{ type: 'love', handle: JANE }], attachments: [{ mimeType: 'image/jpeg', bytes: 2048 }] };
// The app's wait for a chat link (2 minutes in the app), shortened for TS022; the test waits past it by the margin,
// counted from the write, so the app's first look at the row (after the watch's debounce) is well inside it.
const CHAT_LINK_WAIT_MS = 10_000;
const CHAT_LINK_WAIT_MARGIN_MS = 2_000;

// The app's main process stops, its watermark file is set back to before "One", and it is started again: its pass
// sends what is left after that watermark ("Two" and "Three", with their chat) once more.
async function restartFromBeforeOne({ launched, keychain, options, syncCalls }: RecordedLinkedApp, [one, two, three]: Texts, following: () => Promise<void>): Promise<void> {
  await launched.app.stop();
  const path = join(options.messageSync.userDataDir, WATERMARK_FILE);
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { baseUrl: string; rowid: number };
  expect(saved.rowid).toBe(three.rowid);
  writeFileSync(path, JSON.stringify({ ...saved, rowid: one.rowid - 1 }));
  const callsBefore = syncCalls.calls.length;
  await withRestartedApp(
    keychain,
    async (restarted) => {
      await restarted.app.start();
      await vi.waitFor(() => expect(syncCalls.calls.slice(callsBefore)).toContainEqual(expect.objectContaining({ rowids: [two.rowid, three.rowid], status: 200 })), {
        timeout: REPLAY_BUDGET_MS,
        interval: CLOUD_COPY_POLL_MS,
      });
      await following();
    },
    options,
  );
}

// The body of the app's last sync call (the one that carried all three texts) is sent again, unchanged, with the app's test token.
async function resendLastCall({ syncCalls, appToken }: RecordedLinkedApp & { appToken: string }, texts: Texts, following: () => Promise<void>): Promise<void> {
  const last = syncCalls.calls.at(-1);
  expect(last?.rowids).toEqual(texts.map(({ rowid }) => rowid));
  const response = await sendSyncCall({ accessToken: appToken, apiVersion: String(API_VERSION) }, last?.body ?? '');
  expect(response.status).toBe(200);
  await following();
}

// @TS021's Examples.
const REPLAYS: Replay[] = [
  {
    replay: 'the app\'s main process is restarted with its watermark set back to before "One", as if it stopped after the bridge stored them but before it saved the watermark',
    run: restartFromBeforeOne,
  },
  { replay: "the app's last sync call's body is sent to the bridge again, unchanged, with the app's test token", run: resendLastCall },
];

test.each(REPLAYS)(
  'when $replay, every stored text, including one since deleted on the Mac, stays exactly as it was @TS021 @edgePath',
  async ({ run }) => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async (setup) => {
      const { mac, jane, keychain } = setup;
      // The app's test token, minted while the app's access token from the sign-in is still live.
      const appToken = await appTestToken(keychain);
      // And "+15551234567" texted the owner "One", "Two" and "Three", which are in the cloud copy.
      const texts = mac.messages.transaction(() => ['One', 'Two', 'Three'].map((text) => mac.messages.write(jane, { text }))) as Texts;
      const [one, two] = texts;
      for (const { guid, writtenAtMs } of texts) await syncedWithinBudget('messages', guid, writtenAtMs);
      // And the test, as an administrator, has added reactions and attachments fields to "Two" in the cloud copy.
      await writeFirestoreDocument(`messages/${encodeURIComponent(two.guid)}`, ADDED_FIELDS);
      // And the test has recorded every field of the three messages and of the chat.
      const recorded = { messages: await cloudCopy('messages'), chats: await cloudCopy('chats') };
      expect([...recorded.messages.keys()].sort()).toEqual(texts.map(({ guid }) => guid).sort());
      expect(recorded.messages.get(two.guid)).toMatchObject(ADDED_VALUES);
      expect([...recorded.chats.keys()]).toEqual([jane.guid]);
      // And "One" has since been deleted from the Mac's Messages database, with its chat link.
      mac.messages.delete(one);

      // When <replay>.
      await run({ ...setup, appToken }, texts, async () => {
        // Then "One", "Two" and "Three" are each still stored exactly once under their Messages IDs, every field as recorded, updatedAt included.
        // And the cloud copy holds exactly 3 messages.
        const messages = await cloudCopy('messages');
        expect(messages).toEqual(recorded.messages);
        // And "Two" still holds its reactions and attachments fields.
        expect(messages.get(two.guid)).toMatchObject(ADDED_VALUES);
        // And the chat differs from what was recorded only in its syncedAt, which is later; the cloud copy holds exactly 1 chat.
        const chats = await cloudCopy('chats');
        expect([...chats.keys()]).toEqual([jane.guid]);
        const { syncedAt, ...chat } = chats.get(jane.guid) as SyncedDocument;
        const { syncedAt: recordedSyncedAt, ...recordedChat } = recorded.chats.get(jane.guid) as SyncedDocument;
        expect(chat).toEqual(recordedChat);
        expect((syncedAt as Date).getTime()).toBeGreaterThan((recordedSyncedAt as Date).getTime());

        // When "+15551234567" texts the owner "Four".
        const four = mac.messages.write(jane, { text: 'Four' });
        // Then within 5 seconds the cloud copy holds "Four", and the cloud copy holds exactly 4 messages, "One" among them.
        await syncedWithinBudget('messages', four.guid, four.writtenAtMs);
        expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([...texts, four].map(({ guid }) => guid).sort());
      });
    });
  },
  TEST_TIMEOUT_MS,
);

// Messages adds "Unfiled"'s chat link: both arrive, each exactly once, and "Filed" never ahead of "Unfiled".
async function addUnfiledChatLink({ mac, jane }: RecordedLinkedApp, { unfiled, filed }: Unfiled, reader: CloudCopyReader): Promise<void> {
  mac.messages.addChatLink(jane, unfiled);
  // Then within 5 seconds the cloud copy holds "Unfiled" and "Filed", each exactly once.
  const messages = await caughtUp(reader, [unfiled, filed], Date.now(), SYNC_BUDGET_MS);
  expect([...messages.keys()].sort()).toEqual([unfiled.guid, filed.guid].sort());
  expect([unfiled, filed].map(({ guid }) => reader.added.get(guid))).toEqual([1, 1]);
  // And the test reader saw "Unfiled" appear before "Filed".
  expect(snapshotsWithAGap(reader, [unfiled, filed])).toEqual([]);
}

// The app's wait for a chat link passes with no link written for "Unfiled", then "Later" is written: "Filed" and
// "Later" arrive, "Unfiled" never does, and the app's log counts it by ROWID alone.
async function passChatLinkWait({ mac, jane, launched }: RecordedLinkedApp, { unfiled, filed }: Unfiled, reader: CloudCopyReader): Promise<void> {
  await delay(remainingBudgetMs(unfiled.writtenAtMs, CHAT_LINK_WAIT_MS + CHAT_LINK_WAIT_MARGIN_MS));
  const later = mac.messages.write(jane, { text: 'Later' });
  // Then within 5 seconds the cloud copy holds "Filed" and "Later", each exactly once, and not "Unfiled".
  const messages = await caughtUp(reader, [filed, later], later.writtenAtMs, SYNC_BUDGET_MS);
  expect([...messages.keys()].sort()).toEqual([filed.guid, later.guid].sort());
  expect([filed, later].map(({ guid }) => reader.added.get(guid))).toEqual([1, 1]);
  expect(reader.added.has(unfiled.guid)).toBe(false);
  // And the app's log holds a line counting 1 skipped row, with its ROWID and no text.
  expect(launched.logs).toContain(`message sync skipped 1 message with no chat link: rows ${unfiled.rowid}`);
}

// @TS022's Examples.
const RESOLUTIONS: Resolution[] = [
  { resolution: 'Messages adds "Unfiled"\'s chat link', run: addUnfiledChatLink },
  {
    resolution: 'the app\'s wait for a chat link passes with no link written for "Unfiled", and "+15551234567" then texts the owner "Later"',
    run: passChatLinkWait,
  },
];

test.each(RESOLUTIONS)(
  "a text Messages hasn't filed under a chat yet holds back the texts after it until $resolution, so nothing arrives out of order @TS022 @edgePath",
  async ({ run }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner (its wait for a chat link shortened for the test).
    await withRecordedLinkedApp(
      async (setup) => {
        const { mac, jane } = setup;
        // And a test reader is watching the cloud copy.
        const reader = await watchCloudCopy();
        try {
          // When "+15551234567" texts the owner "Unfiled", written with no chat link yet.
          const unfiled = mac.messages.write(jane, { text: 'Unfiled', chatLink: false });
          // And "+15551234567" texts the owner "Filed".
          const filed = mac.messages.write(jane, { text: 'Filed' });
          // Then after 5 seconds neither text is in the cloud copy.
          await delay(remainingBudgetMs(filed.writtenAtMs, SYNC_BUDGET_MS));
          const held = await cloudCopy('messages');
          expect([unfiled, filed].filter(({ guid }) => held.has(guid))).toEqual([]);
          // When <resolution>; then its Thens.
          await run(setup, { unfiled, filed }, reader);
        } finally {
          await reader.close();
        }
      },
      { chatLinkWaitMs: CHAT_LINK_WAIT_MS },
    );
  },
  TEST_TIMEOUT_MS,
);
