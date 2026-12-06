// F012 and F013 send fixtures, on the emulator bridge with a fixture Mac (sync-support's withMacFixture): the linked app
// launched with a Messages stand-in whose osascript runner records each call and, as Messages would, writes the owner's
// row into the fixture chat.db (or fails, writes nothing, writes a row with a send error, or writes it late), so no
// test runs the real osascript; texts queued and their status read through /trpc with the app's own token; and (F013)
// the bridge's send settings, set for a test. F014: the stand-in also answers ioreg (the screen locked or not), records
// the new conversation open would show, and sends it when the verify-then-press script runs with that handle and text
// as its argv and the front window shows that conversation (else it aborts as the script does, pressing nothing; or it
// fails, or denies Accessibility), so no test runs the real ioreg, open or System Events. F016: a text may be queued
// with a sendAt (scheduled), and the app launched with a stand-in for the Mac's time zone. F027: and with the
// permissions check's macOS stand-ins.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, vi } from 'vitest';
import type { SendStatus } from '../../function/src/outbox-store.js';
import { ASKED_BY_OWNER, deleteOutboxDocument, requestTrpc, writeFirestoreDocument, writeSendSettings } from '../../function/test/support.js';
import type { RunProcess } from '../src/keychain.js';
import type { OwnerTimezoneOptions } from '../src/owner-timezone.js';
import type { PermissionCheckOptions } from '../src/permissions.js';
import { appTestToken } from './sync-call-record.js';
import { clearCloudCopy, JANE, linkOwner, withLaunchedApp, withMacFixture, type FixtureChat, type LaunchedApp, type MacFixture, type TestKeychain, type WrittenMessage } from './support.js';

/**
 * What the Messages stand-in does with a send: sends it (writes the owner's row), fails, writes nothing, writes a row with
 * a send error, or sends it late (writes the row only after osascript has returned and the app has read chat.db once).
 */
export type MessagesBehavior = 'sends' | 'fails' | 'writesNothing' | 'sendsWithError' | 'sendsLate' | 'deniesAccessibility';
/** One osascript call: the command, its argv, and when it started. */
export type OsascriptCall = { command: string; args: string[]; at: number };
/**
 * The Messages stand-in: its runner, its calls (ioreg and open too), the rows it wrote, what it does with each next
 * osascript call (`plan`, in order, then `behavior`), the most calls it ran at once, whether ioreg says the screen is
 * locked, the chats a send by GUID lands in (Jane's, and any a test adds), and what Messages' front window shows when the
 * verify-then-press script checks it: the conversation open showed (with its compose field focused), or anything else.
 */
export type FakeMessages = {
  run: RunProcess;
  calls: OsascriptCall[];
  written: WrittenMessage[];
  behavior: MessagesBehavior;
  plan: MessagesBehavior[];
  maxInFlight: number;
  screenLocked: boolean;
  chats: FixtureChat[];
  frontWindow: 'shownConversation' | 'other';
};
export type Queued = { requestId: string; to: string; text: string };
/** A send Messages is asked to make: the text, its target (a chat GUID or a handle) and the service it goes on. */
type MessagesSend = { target: string; text: string; service: string };
/**
 * The launch options of a sending app: the fixture Mac's message sync, the Messages stand-in, and the bridge fetch,
 * (F016) the owner's time zone seam and (F027) the permissions check's macOS stand-ins, if any.
 */
export type SendingOptions = {
  messageSync: MacFixture['appOptions']['messageSync'];
  send: { run: RunProcess; confirmGraceMs: number; confirmPollMs: number };
  fetch?: FetchLike;
  ownerTimezone?: OwnerTimezoneOptions;
  permissions?: PermissionCheckOptions;
};
export type Sending = { mac: MacFixture; jane: FixtureChat; messages: FakeMessages; launched: LaunchedApp; keychain: TestKeychain; token: string; options: SendingOptions };
/** The bridge's send settings (D03 system/settings data), as a test sets them; F015's claim lease too, when given. */
export type SendSettings = { maxAttempts: number; imessageAttemptsBeforeSms: number; backoffBaseSeconds: number; backoffMaxSeconds: number; claimLeaseSeconds?: number };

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
export const OSASCRIPT = '/usr/bin/osascript';
export const IOREG = '/usr/sbin/ioreg';
export const OPEN = '/usr/bin/open';
// How the verify-then-press script (send-core.ts's ui method) sends the conversation open showed, and how it aborts,
// pressing nothing, when the front window is not that conversation.
const PRESS_RETURN = 'keystroke return';
const UNVERIFIED = { status: 1, stdout: '', stderr: 'execution error: The new conversation could not be verified. (9001)\n' };
// A new conversation's URL as send-core.ts builds it: imessage: or sms:, the handle, and the body, URL-encoded.
const NEW_CONVERSATION_URL = /^(imessage|sms):([^?]*)\?body=(.*)$/;
// What osascript prints when System Events refuses a keystroke for want of Accessibility permission.
const NO_ASSISTIVE_ACCESS = 'execution error: System Events got an error: osascript is not allowed assistive access. (-1719)\n';
const OK = { status: 0, stdout: '', stderr: '' };

/** ioreg's answer (-a, a plist) for the console session, with its screen locked or not (the key absent, as macOS does). */
function ioregPlist(locked: boolean): string {
  const lockedKey = locked ? '<key>CGSSessionScreenIsLocked</key><true/>' : '';
  return `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>IOConsoleUsers</key><array><dict>${lockedKey}<key>kCGSSessionOnConsoleKey</key><true/></dict></array></dict></plist>`;
}

function fakeMessages(mac: MacFixture, chats: FixtureChat[]): FakeMessages {
  let inFlight = 0;
  // The new conversation open last showed: its handle, text and service.
  let shown: MessagesSend | undefined;
  const fake: FakeMessages = {
    calls: [],
    written: [],
    behavior: 'sends',
    plan: [],
    maxInFlight: 0,
    screenLocked: false,
    chats,
    frontWindow: 'shownConversation',
    run: async (command, args) => {
      fake.calls.push({ command, args: [...args], at: Date.now() });
      if (command === IOREG) return { ...OK, stdout: ioregPlist(fake.screenLocked) };
      if (command === OPEN) return (shown = shownBy(args[0] ?? '')), OK;
      fake.maxInFlight = Math.max(fake.maxInFlight, ++inFlight);
      try {
        await delay(MESSAGES_DELAY_MS);
        const send = sendOf(args, fake.frontWindow === 'shownConversation' ? shown : undefined);
        return send === undefined ? UNVERIFIED : messagesDoes(fake.plan.shift() ?? fake.behavior, send);
      } finally {
        inFlight -= 1;
      }
    },
  };
  // What Messages makes of a send of this text to this target on this service, as the behavior says.
  function messagesDoes(behavior: MessagesBehavior, { target, text, service }: MessagesSend) {
    if (behavior === 'fails') return { status: 1, stdout: '', stderr: `execution error: Messages got an error: Can’t send "${text}" to ${target}. (-1728)\n` };
    if (behavior === 'deniesAccessibility') return { status: 1, stdout: '', stderr: NO_ASSISTIVE_ACCESS };
    if (behavior === 'writesNothing') return OK;
    const chat = chatFor(target, service);
    const write = () => fake.written.push(mac.messages.write(chat, { text, fromMe: true, columns: { error: behavior === 'sendsWithError' ? SEND_ERROR : 0 } }));
    if (behavior === 'sendsLate') setTimeout(write, LATE_ROW_MS);
    else write();
    return OK;
  }
  // The chat a send to this target lands in: that chat, or for a participant send, a new one-to-one chat with it on the
  // script's service.
  function chatFor(target: string, service: string): FixtureChat {
    const chat = chats.find(({ guid }) => guid === target) ?? mac.messages.oneToOneChat(target, service);
    if (!chats.includes(chat)) chats.push(chat);
    return chat;
  }
  return fake;
}

// The send an osascript call asks of Messages: the verify-then-press script's, the conversation the front window shows
// when its argv's handle and text are that conversation's, else none (it aborts); any other's, its argv's text to its
// target, on its script's account.
function sendOf(args: readonly string[], frontConversation: MessagesSend | undefined): MessagesSend | undefined {
  const [, script = '', , first = '', second = '', third = ''] = args;
  if (!script.includes(PRESS_RETURN)) return { target: second, text: first, service: script.includes(SMS_ACCOUNT) ? 'SMS' : 'iMessage' };
  return frontConversation?.target === second && frontConversation.text === third ? frontConversation : undefined;
}

// The conversation open shows for a new conversation's URL: its handle, text and service (sms: SMS, else iMessage).
function shownBy(url: string): MessagesSend | undefined {
  const [, scheme, handle = '', body = ''] = NEW_CONVERSATION_URL.exec(url) ?? [];
  return scheme === undefined ? undefined : { target: decodeURIComponent(handle), text: decodeURIComponent(body), service: scheme === 'sms' ? 'SMS' : 'iMessage' };
}

/**
 * Runs the body on a fixture Mac with a one-to-one iMessage chat with Jane and the app launched with the Messages
 * stand-in (and this bridge fetch, owner's time zone seam and permissions check stand-ins, if any), linked as the owner.
 */
export async function withSendingApp(
  body: (sending: Sending) => Promise<void>,
  { fetch, ownerTimezone, permissions }: Pick<SendingOptions, 'fetch' | 'ownerTimezone' | 'permissions'> = {},
): Promise<void> {
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const messages = fakeMessages(mac, [jane]);
    const options: SendingOptions = {
      messageSync: mac.appOptions.messageSync,
      send: { run: messages.run, confirmGraceMs: GRACE_MS, confirmPollMs: POLL_MS },
      ...(fetch && { fetch }),
      ...(ownerTimezone && { ownerTimezone }),
      ...(permissions && { permissions }),
    };
    await withLaunchedApp(async (launched, keychain) => {
      await linkOwner(launched);
      await body({ mac, jane, messages, launched, keychain, token: await appTestToken(keychain), options });
    }, options);
  });
}

/**
 * A client queues a text through outbox.create (a new requestId and text unless given); the bridge answers queued, or
 * (F016) scheduled when it is given a sendAt (a local date-time, in its timezone when given).
 */
export async function queueSend(
  token: string,
  to: string,
  { requestId = randomUUID() as string, text = `F012 text ${randomUUID()}`, sendAt, timezone }: { requestId?: string; text?: string; sendAt?: string; timezone?: string } = {},
): Promise<Queued> {
  onTestFinished(() => deleteOutboxDocument(requestId));
  const response = await requestTrpc(token, 'outbox.create', { requestId, to, text, ...(sendAt !== undefined && { sendAt }), ...(timezone !== undefined && { timezone }), askedBy: ASKED_BY_OWNER });
  expect(response.status).toBe(200);
  expect(await trpcData(response)).toMatchObject({ requestId, status: sendAt === undefined ? 'queued' : 'scheduled' });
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
  return osascriptCalls({ calls }).map(({ args }) => args.slice(3));
}

/** The osascript calls only (no ioreg or open), in order. */
export function osascriptCalls({ calls }: Pick<FakeMessages, 'calls'>): OsascriptCall[] {
  return calls.filter(({ command }) => command === OSASCRIPT);
}

/** Whether this osascript call sent through the SMS account. */
export function sentAsSms({ args }: OsascriptCall): boolean {
  return args[1]?.includes(SMS_ACCOUNT) ?? false;
}

/** At the end of the test, removes any pause of all sends from system/settings (F019), its other fields kept. */
export function resumeWhenFinished(): void {
  onTestFinished(() => writeFirestoreDocument('system/settings', {}, ['data.sendsPaused', 'data.sendsPausedAt']));
}

/** Sets the bridge's send settings for texts queued from now to the end of the test (F013), then removes them. */
export async function useSendSettings(settings: SendSettings): Promise<void> {
  await writeSendSettings(settings);
  onTestFinished(() => writeSendSettings(null));
}
