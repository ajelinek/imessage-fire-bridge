// F012 and F013 send fixtures, on the emulator bridge with a fixture Mac (sync-support's withMacFixture): the linked app
// launched with a Messages stand-in whose osascript runner records each call and, as Messages would, writes the owner's
// row into the fixture chat.db (or fails, writes nothing, writes a row with a send error, or writes it late), so no test runs the real
// osascript; texts queued and their status read through /trpc with the app's own token; and (F013) the bridge's send
// settings, set for a test.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, vi } from 'vitest';
import type { SendStatus } from '../../function/src/outbox-store.js';
import { deleteOutboxDocument, requestTrpc, writeSendSettings } from '../../function/test/support.js';
import type { RunProcess } from '../src/keychain.js';
import { appTestToken } from './sync-call-record.js';
import { clearCloudCopy, JANE, linkOwner, withLaunchedApp, withMacFixture, type FixtureChat, type LaunchedApp, type MacFixture, type TestKeychain, type WrittenMessage } from './support.js';

/**
 * What the Messages stand-in does with a send: sends it (writes the owner's row), fails, writes nothing, writes a row with
 * a send error, or sends it late (writes the row only after osascript has returned and the app has read chat.db once).
 */
export type MessagesBehavior = 'sends' | 'fails' | 'writesNothing' | 'sendsWithError' | 'sendsLate';
/** One osascript call: the command, its argv, and when it started. */
export type OsascriptCall = { command: string; args: string[]; at: number };
/**
 * The Messages stand-in: its runner, its calls, the rows it wrote, what it does with each next send (`plan`, in order,
 * then `behavior`), and the most sends it ran at once.
 */
export type FakeMessages = { run: RunProcess; calls: OsascriptCall[]; written: WrittenMessage[]; behavior: MessagesBehavior; plan: MessagesBehavior[]; maxInFlight: number };
export type Queued = { requestId: string; to: string; text: string };
/** The launch options of a sending app: the fixture Mac's message sync, the Messages stand-in, and the bridge fetch, if any. */
export type SendingOptions = { messageSync: MacFixture['appOptions']['messageSync']; send: { run: RunProcess; confirmGraceMs: number; confirmPollMs: number }; fetch?: FetchLike };
export type Sending = { mac: MacFixture; jane: FixtureChat; messages: FakeMessages; launched: LaunchedApp; keychain: TestKeychain; token: string; options: SendingOptions };
/** The bridge's send settings (D03 system/settings data), as a test sets them. */
export type SendSettings = { maxAttempts: number; imessageAttemptsBeforeSms: number; backoffBaseSeconds: number; backoffMaxSeconds: number };

// How long the app waits for a sent row, and how often it reads chat.db meanwhile (shortened from 60 s and 2 s).
export const GRACE_MS = 2_000;
const POLL_MS = 100;
// How long the Messages stand-in takes over a send, so two sends at once would overlap.
const MESSAGES_DELAY_MS = 200;
// How long after osascript returns a late send's row is written: after the app's first reads of chat.db, within the grace.
const LATE_ROW_MS = 3 * POLL_MS;
// A queued text reaches its next status within this long.
export const STATUS_WAIT_MS = 10_000;
// The error column Messages writes on a send that failed after osascript returned.
export const SEND_ERROR = 22;
export const NEW_HANDLE = '+15559876543';
// How a send script picks the SMS account (send-core.ts's participant script for SMS).
const SMS_ACCOUNT = 'service type = SMS';

function fakeMessages(mac: MacFixture, chats: FixtureChat[]): FakeMessages {
  let inFlight = 0;
  const fake: FakeMessages = {
    calls: [],
    written: [],
    behavior: 'sends',
    plan: [],
    maxInFlight: 0,
    run: async (command, args) => {
      fake.calls.push({ command, args: [...args], at: Date.now() });
      fake.maxInFlight = Math.max(fake.maxInFlight, ++inFlight);
      const behavior = fake.plan.shift() ?? fake.behavior;
      try {
        await delay(MESSAGES_DELAY_MS);
        const [, script = '', , text = '', target = ''] = args;
        if (behavior === 'fails') return { status: 1, stdout: '', stderr: `execution error: Messages got an error: Can’t send "${text}" to ${target}. (-1728)\n` };
        if (behavior === 'writesNothing') return { status: 0, stdout: '', stderr: '' };
        const chat = chatFor(target, script.includes(SMS_ACCOUNT) ? 'SMS' : 'iMessage');
        const write = () => fake.written.push(mac.messages.write(chat, { text, fromMe: true, columns: { error: behavior === 'sendsWithError' ? SEND_ERROR : 0 } }));
        if (behavior === 'sendsLate') setTimeout(write, LATE_ROW_MS);
        else write();
        return { status: 0, stdout: '', stderr: '' };
      } finally {
        inFlight -= 1;
      }
    },
  };
  // The chat a send to this target lands in: that chat, or for a participant send, a new one-to-one chat with it on the
  // script's service.
  function chatFor(target: string, service: string): FixtureChat {
    const chat = chats.find(({ guid }) => guid === target) ?? mac.messages.oneToOneChat(target, service);
    if (!chats.includes(chat)) chats.push(chat);
    return chat;
  }
  return fake;
}

/**
 * Runs the body on a fixture Mac with a one-to-one iMessage chat with Jane and the app launched with the Messages
 * stand-in (and this bridge fetch, if any), linked as the owner.
 */
export async function withSendingApp(body: (sending: Sending) => Promise<void>, { fetch }: { fetch?: FetchLike } = {}): Promise<void> {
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
export async function queueSend(token: string, to: string, { requestId = randomUUID() as string, text = `F012 text ${randomUUID()}` } = {}): Promise<Queued> {
  onTestFinished(() => deleteOutboxDocument(requestId));
  const response = await requestTrpc(token, 'outbox.create', { requestId, to, text });
  expect(response.status).toBe(200);
  expect(await trpcData(response)).toMatchObject({ requestId, status: 'queued' });
  return { requestId, to, text };
}

export async function sendStatus(token: string, requestId: string): Promise<SendStatus> {
  const response = await requestTrpc(token, 'outbox.status', { requestId }, { query: true });
  expect(response.status).toBe(200);
  return (await trpcData(response)) as SendStatus;
}

/** The request's status once it reaches this one (within the wait). */
export function statusReaches(token: string, requestId: string, status: SendStatus['status'], timeout = STATUS_WAIT_MS): Promise<SendStatus> {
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
export function sendArgs({ calls }: FakeMessages): string[][] {
  return calls.map(({ args }) => args.slice(3));
}

/** Whether this osascript call sent through the SMS account. */
export function sentAsSms({ args }: OsascriptCall): boolean {
  return args[1]?.includes(SMS_ACCOUNT) ?? false;
}

/** Sets the bridge's send settings for texts queued from now to the end of the test (F013), then removes them. */
export async function useSendSettings(settings: SendSettings): Promise<void> {
  await writeSendSettings(settings);
  onTestFinished(() => writeSendSettings(null));
}
