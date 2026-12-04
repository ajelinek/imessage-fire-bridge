// F012 TS101-TS106: the linked app sends the bridge's queued texts through Messages, on the emulator bridge with a fixture
// Mac (sync-support's withMacFixture). Messages is a stand-in: its osascript runner records each call and, as Messages
// would, writes the owner's row into the fixture chat.db (or fails, writes nothing, or writes a row with a send error),
// so no test runs the real osascript. Texts are queued and their status read through /trpc with the app's own token.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { SendStatus } from '../../function/src/outbox-store.js';
import { deleteOutboxDocument, requestTrpc, writeFirestoreDocument } from '../../function/test/support.js';
import type { RunProcess } from '../src/keychain.js';
import { appTestToken } from './sync-call-record.js';
import {
  clearCloudCopy,
  JANE,
  linkOwner,
  setSendRequestStatus,
  SYNC_BUDGET_MS,
  syncedWithinBudget,
  timestamp,
  withLaunchedApp,
  withMacFixture,
  withRestartedApp,
  type FixtureChat,
  type LaunchedApp,
  type MacFixture,
  type TestKeychain,
  type WrittenMessage,
} from './support.js';

/** What the Messages stand-in does with a send: sends it (writes the owner's row), fails, writes nothing, or writes a row with a send error. */
type MessagesBehavior = 'sends' | 'fails' | 'writesNothing' | 'sendsWithError';
/** One osascript call: the command, its argv, and when it started. */
type OsascriptCall = { command: string; args: string[]; at: number };
type FakeMessages = { run: RunProcess; calls: OsascriptCall[]; written: WrittenMessage[]; behavior: MessagesBehavior; maxInFlight: number };
type Queued = { requestId: string; to: string; text: string };
/** The launch options of a sending app: the fixture Mac's message sync, the Messages stand-in, and the bridge fetch, if any. */
type SendingOptions = { messageSync: MacFixture['appOptions']['messageSync']; send: { run: RunProcess; confirmGraceMs: number; confirmPollMs: number }; fetch?: FetchLike };
type Sending = { mac: MacFixture; jane: FixtureChat; messages: FakeMessages; launched: LaunchedApp; keychain: TestKeychain; token: string; options: SendingOptions };
/** Claims the test holds at the bridge's door, by requestId: each resolves `reached` when the app's claim arrives. */
type ClaimHolds = { fetch: FetchLike; hold(requestId: string): { reached: Promise<void>; release(): void } };

// How long the app waits for a sent row, and how often it reads chat.db meanwhile (shortened from 60 s and 2 s).
const GRACE_MS = 2_000;
const POLL_MS = 100;
// How long the Messages stand-in takes over a send, so two sends at once would overlap.
const MESSAGES_DELAY_MS = 200;
// A queued text reaches its next status within this long.
const STATUS_WAIT_MS = 10_000;
// The error column Messages writes on a send that failed after osascript returned.
const SEND_ERROR = 22;
const NEW_HANDLE = '+15559876543';
const CLAIM_PATH = '/trpc/outbox.claim';

function fakeMessages(mac: MacFixture, chats: FixtureChat[]): FakeMessages {
  let inFlight = 0;
  const fake: FakeMessages = {
    calls: [],
    written: [],
    behavior: 'sends',
    maxInFlight: 0,
    run: async (command, args) => {
      fake.calls.push({ command, args: [...args], at: Date.now() });
      fake.maxInFlight = Math.max(fake.maxInFlight, ++inFlight);
      try {
        await delay(MESSAGES_DELAY_MS);
        const [, , , text = '', target = ''] = args;
        if (fake.behavior === 'fails') return { status: 1, stdout: '', stderr: `execution error: Messages got an error: Can’t send "${text}" to ${target}. (-1728)\n` };
        if (fake.behavior !== 'writesNothing') fake.written.push(mac.messages.write(chatFor(target), { text, fromMe: true, columns: { error: fake.behavior === 'sendsWithError' ? SEND_ERROR : 0 } }));
        return { status: 0, stdout: '', stderr: '' };
      } finally {
        inFlight -= 1;
      }
    },
  };
  // The chat a send to this target lands in: that chat, or for a participant send, a new one-to-one chat with it.
  function chatFor(target: string): FixtureChat {
    const chat = chats.find(({ guid }) => guid === target) ?? mac.messages.oneToOneChat(target, 'iMessage');
    if (!chats.includes(chat)) chats.push(chat);
    return chat;
  }
  return fake;
}

/**
 * Runs the body on a fixture Mac with a one-to-one iMessage chat with Jane and the app launched with the Messages
 * stand-in (and this bridge fetch, if any), linked as the owner.
 */
async function withSendingApp(body: (sending: Sending) => Promise<void>, { fetch }: { fetch?: FetchLike } = {}): Promise<void> {
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const messages = fakeMessages(mac, [jane]);
    const options: SendingOptions = {
      messageSync: mac.appOptions.messageSync,
      send: { run: messages.run, confirmGraceMs: GRACE_MS, confirmPollMs: POLL_MS },
      ...(fetch && { fetch }),
    };
    await withLaunchedApp(async (launched, keychain) => {
      await linkOwner(launched);
      await body({ mac, jane, messages, launched, keychain, token: await appTestToken(keychain), options });
    }, options);
  });
}

/** A client queues a text through outbox.create (a new requestId and text unless given); the bridge answers queued. */
async function queueSend(token: string, to: string, { requestId = randomUUID() as string, text = `F012 text ${randomUUID()}` } = {}): Promise<Queued> {
  onTestFinished(() => deleteOutboxDocument(requestId));
  const response = await requestTrpc(token, 'outbox.create', { requestId, to, text });
  expect(response.status).toBe(200);
  expect(await trpcData(response)).toMatchObject({ requestId, status: 'queued' });
  return { requestId, to, text };
}

async function sendStatus(token: string, requestId: string): Promise<SendStatus> {
  const response = await requestTrpc(token, 'outbox.status', { requestId }, { query: true });
  expect(response.status).toBe(200);
  return (await trpcData(response)) as SendStatus;
}

/** The request's status once it reaches this one (within the wait). */
function statusReaches(token: string, requestId: string, status: SendStatus['status'], timeout = STATUS_WAIT_MS): Promise<SendStatus> {
  return vi.waitFor(
    async () => {
      const current = await sendStatus(token, requestId);
      if (current.status !== status) throw new Error(`the request is ${current.status}, not ${status}, after ${timeout} ms`);
      return current;
    },
    { timeout, interval: 100 },
  );
}

async function trpcData(response: Response): Promise<unknown> {
  return ((await response.json()) as { result: { data: unknown } }).result.data;
}

/** The argv after the script and its "--" (text, target) of each osascript call, in order. */
function sendArgs({ calls }: FakeMessages): string[][] {
  return calls.map(({ args }) => args.slice(3));
}

/** Jane texts the owner and the sync stores her chat in the cloud copy, so a text can be queued to it. */
async function janeChatSynced({ mac, jane }: Pick<Sending, 'mac' | 'jane'>): Promise<void> {
  const since = Date.now();
  mac.messages.write(jane, { text: 'Are you coming?' });
  await syncedWithinBudget('chats', jane.guid, since);
}

/** Holds the app's claim of each request the test names until the test releases it; any other call goes through. */
function claimHolds(): ClaimHolds {
  const holds = new Map<string, { arrived: () => void; released: Promise<void> }>();
  const fetchThrough: FetchLike = async (url, init) => {
    if (String(url).includes(CLAIM_PATH)) {
      const held = holds.get((JSON.parse(String(init?.body)) as { requestId: string }).requestId);
      held?.arrived();
      await held?.released;
    }
    return fetch(url, init);
  };
  return {
    fetch: fetchThrough,
    hold(requestId) {
      let arrived = () => {};
      let release = () => {};
      const reached = new Promise<void>((resolve) => (arrived = resolve));
      holds.set(requestId, { arrived: () => arrived(), released: new Promise<void>((resolve) => (release = resolve)) });
      return { reached, release: () => release() };
    },
  };
}

test(
  'a queued text is claimed, sent to its chat through Messages, confirmed from chat.db and recorded sent, then delivered once the sync pushes its receipt @TS101 @happyPath',
  { timeout: 60_000 },
  () =>
    withSendingApp(async (sending) => {
      const { mac, jane, messages, token } = sending;
      // Given Jane's chat is in the cloud copy.
      await janeChatSynced(sending);
      // When a client queues a text to Jane's chat.
      const request = await queueSend(token, jane.guid);
      // Then the app sends it once through osascript by the chat method, the text and chat GUID as argv only.
      const sent = await statusReaches(token, request.requestId, 'sent');
      expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
      expect(messages.calls[0]?.command).toMatch(/\/osascript$/);
      expect(messages.calls[0]?.args[0]).toBe('-e');
      expect(messages.calls[0]?.args[1]).not.toContain(request.text);
      expect(messages.calls[0]?.args[2]).toBe('--');
      // And the request is sent as the owner's row Messages wrote, with one attempt recorded.
      const [written] = messages.written;
      expect(sent).toMatchObject({ sentMessageGuid: written?.guid, reason: null, attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'sent' }] });
      // When Messages records its delivery and the sync pushes it.
      if (written !== undefined) mac.messages.markReceipt(written, 'delivered');
      // Then the request is delivered.
      await statusReaches(token, request.requestId, 'delivered', SYNC_BUDGET_MS + STATUS_WAIT_MS);
    }),
);

test('a handle with a one-to-one chat is sent to that chat, and a handle with none as a participant of the iMessage account @TS102', { timeout: 60_000 }, () =>
  withSendingApp(async ({ jane, messages, token }) => {
    const toJane = await queueSend(token, JANE);
    const janeSent = await statusReaches(token, toJane.requestId, 'sent');
    const toNew = await queueSend(token, NEW_HANDLE);
    const newSent = await statusReaches(token, toNew.requestId, 'sent');
    expect(sendArgs(messages)).toEqual([
      [toJane.text, jane.guid],
      [toNew.text, NEW_HANDLE],
    ]);
    expect(janeSent.attempts).toMatchObject([{ method: 'chat', result: 'sent' }]);
    expect(newSent).toMatchObject({ sentMessageGuid: messages.written[1]?.guid, attempts: [{ method: 'participant', result: 'sent' }] });
  }),
);

// @TS103's Examples: what Messages does with the send, and what the request becomes.
const FAILURES: { case: string; behavior: MessagesBehavior; reason: string; attempt: Record<string, string> }[] = [
  { case: 'osascript fails', behavior: 'fails', reason: 'messages_error', attempt: { result: 'error', error: 'osascript exit 1 (-1728)' } },
  { case: 'no sent row appears within the grace', behavior: 'writesNothing', reason: 'no_match', attempt: { result: 'no_match' } },
  { case: 'the sent row has a send error', behavior: 'sendsWithError', reason: 'send_error', attempt: { result: 'error', error: `Messages error ${SEND_ERROR}` } },
];

test('a send that fails is recorded failed with its reason and one attempt @TS103 @errorPath', { timeout: 90_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    for (const { behavior, reason, attempt } of FAILURES) {
      messages.behavior = behavior;
      const request = await queueSend(token, JANE);
      const failed = await statusReaches(token, request.requestId, 'failed', GRACE_MS + STATUS_WAIT_MS);
      expect(failed, behavior).toMatchObject({ reason, sentMessageGuid: null, attempts: [{ n: 1, method: 'chat', ...attempt }] });
      expect(failed.attempts, behavior).toHaveLength(1);
    }
    expect(messages.calls).toHaveLength(FAILURES.length);
  }),
);

test('a text is sent once however often its request changes, and one whose claim the bridge declines is never sent @TS104', { timeout: 60_000 }, async () => {
  const claims = claimHolds();
  await withSendingApp(
    async ({ messages, launched, token }) => {
      // Given the app's claim of a queued text is held at the bridge's door.
      const onceId = randomUUID();
      const once = claims.hold(onceId);
      const request = await queueSend(token, JANE, { requestId: onceId });
      await once.reached;
      // When the request changes twice more while it is still queued.
      for (let change = 0; change < 2; change += 1) await writeFirestoreDocument(`outbox/${onceId}`, { updatedAt: timestamp(Date.now()) });
      await delay(500);
      once.release();
      // Then it is sent once, with one attempt.
      const sent = await statusReaches(token, onceId, 'sent');
      expect(sent.attempts).toHaveLength(1);

      // Given another queued text whose claim is held, and another sender claims it meanwhile.
      const declinedId = randomUUID();
      const declined = claims.hold(declinedId);
      await queueSend(token, JANE, { requestId: declinedId });
      await declined.reached;
      await setSendRequestStatus(declinedId, 'claimed');
      declined.release();
      // Then the bridge declines the app's claim, and the app never sends it.
      await vi.waitFor(() => expect(launched.logs).toContain(`send not claimed: requestId=${declinedId}`), { timeout: STATUS_WAIT_MS, interval: 50 });
      await delay(500);
      expect(sendArgs(messages).map(([text]) => text)).toEqual([request.text]);
    },
    { fetch: claims.fetch },
  );
});

test(
  'texts queued while the app is not linked stay queued and are sent once it links, one after the other, oldest first @TS105 @TS104',
  { timeout: 60_000 },
  () =>
    withSendingApp(async ({ messages, launched, keychain, token, options }) => {
      // Given the app is not linked.
      await launched.app.stop();
      // When a client queues two texts, the older one under a requestId that sorts after the newer one's.
      const older = await queueSend(token, JANE, { requestId: `f${randomUUID().slice(1)}` });
      const newer = await queueSend(token, JANE, { requestId: `0${randomUUID().slice(1)}` });
      // Then both stay queued, and nothing is sent.
      await delay(1_000);
      expect((await sendStatus(token, older.requestId)).status).toBe('queued');
      expect((await sendStatus(token, newer.requestId)).status).toBe('queued');
      expect(messages.calls).toEqual([]);
      // When the app starts again and links.
      await withRestartedApp(
        keychain,
        async (restarted) => {
          await restarted.app.start();
          // Then both are sent, the older first, the newer only once the older's attempt is recorded.
          const olderSent = await statusReaches(token, older.requestId, 'sent');
          await statusReaches(token, newer.requestId, 'sent');
          expect(sendArgs(messages).map(([text]) => text)).toEqual([older.text, newer.text]);
          expect(messages.maxInFlight).toBe(1);
          expect(messages.calls[1]?.at).toBeGreaterThanOrEqual(Date.parse(olderSent.sentAt ?? ''));
        },
        options,
      );
    }),
);

test('no app log line names a recipient, a text or a chat GUID @TS106', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    const { jane, messages, launched, token } = sending;
    await janeChatSynced(sending);
    const toChat = await queueSend(token, jane.guid);
    await statusReaches(token, toChat.requestId, 'sent');
    const toNew = await queueSend(token, NEW_HANDLE);
    await statusReaches(token, toNew.requestId, 'sent');
    messages.behavior = 'fails';
    const refused = await queueSend(token, JANE);
    await statusReaches(token, refused.requestId, 'failed');

    const secrets = [jane.guid, JANE, NEW_HANDLE, ...[toChat, toNew, refused].map(({ text }) => text)];
    expect(launched.logs.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    // And each request's lines name it by its requestId.
    for (const { requestId } of [toChat, toNew, refused]) expect(launched.logs.some((line) => line.includes(`requestId=${requestId}`))).toBe(true);
  }),
);
