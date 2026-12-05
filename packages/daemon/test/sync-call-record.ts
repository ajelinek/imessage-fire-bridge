// The stand-in's record of each sync call (F005): the app's calls to the bridge's tRPC router (/trpc), made through the
// bridge stand-in (support's switchableBridge), with when each was made, its body as sent and that body's size in
// bytes, the ROWIDs of the messages it carried, the Authorization header it carried (kept in memory, never logged), and
// how it was answered (its status and body); a test may script how each of the app's next sync calls is answered
// (answerWith: with an HTTP error, or held: accepted and never answered or passed on), or have the stand-in itself
// answer them (`bridge`, e.g. answerOnceAsExpiredSession on SYNC_CALL_PATH). Every other bridge call passes through
// unrecorded, as do the settings.* procedures (F016's owner zone, F019's pause read on Linked): they are not sync calls.
// F007 adds each call's procedure (sync.pushMessages or sync.wipe) and when it was answered, and an answer
// the stand-in keeps from the app until the test releases it (holdAnswer, holdNthAnswer), and the failing or held
// answers from the nth call of a procedure on (answerFromNth). Also TSM004's setup for a scenario that
// reads that record (withRecordedLinkedApp), TSM004's pauses of the app (sleepAndWake, stopAndStart,
// tenSecondsAfterLinked), a replay's setback of the app's saved watermark (rewindWatermark), a first start's
// replacement of it (replaceWatermark), and the sync calls a test sends straight to the bridge as the app
// (appTestToken, appTestCredential, sendSyncCall, resendLastSyncCall), with the bodies they carry (wellFormedSyncCall,
// sentinelSyncCall) and the check that a refused one is never logged as pushed (expectNotPushed),
// and the app's log lines for confirmed calls with their counts (pushedLines, carriesChanges, carriedCounts, total),
// and the calls that carried changes with the counts they were answered with (answeredChangeCalls, answeredCounts).
import { randomInt, randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect } from 'vitest';
import { API_VERSION, API_VERSION_HEADER } from '../../function/src/api-contract.js';
import type { PushMessagesInput } from '../../function/src/router.js';
import { longLivedCopy, PUBLIC_BASE_URL } from '../../function/test/support.js';
import { ChatDb } from '../src/chat-db.js';
import type { MessageSyncPaths } from '../src/sync.js';
import { randomPhone, SENTINEL_LENGTH, type Sentinels } from './sentinels.js';
import {
  alertStandIn,
  bridgeLogLinesWithin,
  clearCloudCopy,
  JANE,
  linkOwner,
  OUTAGE_RETRY_MS,
  storedTokens,
  switchableBridge,
  SYNC_PUSHED_PREFIX,
  waitForMenuLines,
  withLaunchedApp,
  withMacFixture,
  withRestartedApp,
  type AlertStandIn,
  type FixtureChat,
  type FixtureMessagesOptions,
  type LaunchedApp,
  type MacFixture,
  type SwitchableBridge,
  type TestKeychain,
} from './support.js';

const TRPC_PATH_PREFIX = '/trpc/';
/** Bridge calls under this prefix are the app's settings calls (F016, F019), never sync calls: passed through unrecorded. */
const SETTINGS_PATH_PREFIX = `${TRPC_PATH_PREFIX}settings.`;
/** The app's sync calls' procedures on the bridge's tRPC router: its push calls and (F007) its wipe calls. */
export const PUSH_PROCEDURE = 'sync.pushMessages';
export const WIPE_PROCEDURE = 'sync.wipe';
/** Whether this sync call is a wipe call (F007), one that removes documents from the cloud copy. */
export function isWipeCall({ procedure }: SyncCall): boolean {
  return procedure === WIPE_PROCEDURE;
}
/** The path of the app's sync call (sync.pushMessages on the bridge's tRPC router). */
export const SYNC_CALL_PATH = `${TRPC_PATH_PREFIX}${PUSH_PROCEDURE}`;
/** The HTTP status of a sync call the bridge answered. */
export const ANSWERED_STATUS = 200;
/** The safety poll, lengthened beyond the scenario (TSM004), so only the scenario's own steps start a sync pass. */
export const POLL_BEYOND_SCENARIO_MS = 10 * 60 * 1_000;
/**
 * "A lifetime longer than the scenario" for a test's minted tokens: the emulator's own access tokens last 5 seconds.
 */
export const TEST_TOKEN_LIFETIME_S = 10 * 60;
/** How long after the restarted app's menu shows "Linked" again a test checks that nothing changed. */
const AFTER_LINKED_MS = 10_000;
/** The restarted app has signed in again and replayed its pass within this long. */
export const REPLAY_BUDGET_MS = 15_000;
// The app's watermark file in its data folder (history-state.ts): the bridge it belongs to, the last ROWID the bridge
// confirmed, (from F006) the change cursor and (from F007) the history load's fields.
const WATERMARK_FILE = 'message-sync.json';

/**
 * The credential a test's sync call is sent with: a bearer token (none when absent) and the API version header's text.
 */
export type SyncCredential = { accessToken?: string; apiVersion: string };

/**
 * One sync call the app made or tried: when (epoch ms), its procedure (F007), its body (the bytes as sent, as text) and
 * its size in bytes, the ROWIDs of the messages it carried, in order, its Authorization header (undefined when it
 * carried none), the HTTP status it was answered with (undefined until it is answered, and for a call refused at the
 * connection), the answer's body as text (F006; undefined until it is answered), and when the app got the answer (F007).
 */
export type SyncCall = {
  atMs: number;
  procedure: string;
  body: string;
  bytes: number;
  rowids: number[];
  authorization: string | undefined;
  status: number | undefined;
  answer: string | undefined;
  answeredAtMs: number | undefined;
};
/** A sync call the stand-in holds: accepted, and never answered or passed on; it ends only when the app abandons it. */
export const HELD = 'held';
/**
 * A sync call whose answer the stand-in keeps (F007): the call reaches the bridge, and its answer reaches the app only
 * once `released` settles (or the app abandons the call); `held` is told when the stand-in starts keeping it.
 */
export type HeldAnswer = { held(): void; released: Promise<void> };
/**
 * How the stand-in answers the app's sync calls from when it is scripted: given each call's place among them (0 for the
 * first) and the call itself, an HTTP status (with no body) answers it without reaching the bridge, as a failing bridge
 * answers; HELD holds it, as a hung bridge does; a HeldAnswer passes it on and keeps the bridge's answer until it is
 * released; undefined passes it on.
 */
export type SyncCallScript = (index: number, call: SyncCall) => number | typeof HELD | HeldAnswer | undefined;
/** A HeldAnswer for a script, with a promise of when the stand-in starts keeping the answer, and its release. */
export type AnswerHold = { hold: HeldAnswer; reached: Promise<void>; release(): void };
/**
 * The fetch for the app's launch options, recording each sync call it passes on to the stand-in, the record so far,
 * and the script for how the app's sync calls are answered from now on (every one passes on until scripted).
 */
export type SyncCallRecord = { fetch: FetchLike; calls: SyncCall[]; answerWith(script: SyncCallScript): void };

/**
 * TSM004's recorded setup: the Mac fixture with its one-to-one iMessage chat with "+15551234567" (`jane`), the
 * stand-in's record of the app's sync calls, the stand-in itself (`bridge`), the confirmation alert stand-in (`alerts`,
 * F007's rebuild alert), and the app launched with them (`options`) and linked as the owner.
 */
export type RecordedLinkedApp = {
  mac: MacFixture;
  jane: FixtureChat;
  syncCalls: SyncCallRecord;
  bridge: SwitchableBridge;
  alerts: AlertStandIn;
  launched: LaunchedApp;
  keychain: TestKeychain;
  options: { messageSync: MessageSyncPaths; fetch: FetchLike; isOnline: () => boolean; retryDelayMs: number; confirm: AlertStandIn['confirm'] };
};

/**
 * Runs the body with an empty cloud copy, the bridge behind its public address through the test's stand-in (which
 * records the app's sync calls), the confirmation alert stand-in (which records each alert and answers it with the
 * button a step chooses), the Mac's Messages database holding a one-to-one iMessage chat with "+15551234567",
 * and the app linked as the owner, with the safety poll lengthened beyond the scenario, the Mac's network read from the
 * stand-in and the outage retry shortened (as in F005's TS012, so the app recovers from the stand-in's outages within
 * the scenario), and the scenario's own sync settings (`messageSync`, e.g. a shortened sync call timeout) and Messages
 * database (`chatDb`, e.g. an older macOS's missing columns), and what it does before the app first links
 * (`beforeLink`: the rows it writes then, which F007's first-run load stores, what it starts watching on the app, how
 * the app's first sync calls are answered, and the apps it connects first, awaited before the link).
 */
export async function withRecordedLinkedApp(
  body: (setup: RecordedLinkedApp) => Promise<void>,
  messageSync: Partial<MessageSyncPaths> = {},
  chatDb: FixtureMessagesOptions = {},
  beforeLink: (mac: MacFixture, jane: FixtureChat, launched: LaunchedApp, syncCalls: SyncCallRecord) => void | Promise<void> = () => undefined,
): Promise<void> {
  await clearCloudCopy();
  const bridge = await switchableBridge();
  const syncCalls = recordSyncCalls(bridge);
  const alerts = alertStandIn();
  await withMacFixture(async (mac) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const options = {
      messageSync: { ...mac.appOptions.messageSync, pollMs: POLL_BEYOND_SCENARIO_MS, ...messageSync },
      fetch: syncCalls.fetch,
      isOnline: bridge.isOnline,
      retryDelayMs: OUTAGE_RETRY_MS,
      confirm: alerts.confirm,
    };
    await withLaunchedApp(async (launched, keychain) => {
      await beforeLink(mac, jane, launched, syncCalls);
      await linkOwner(launched);
      await body({ mac, jane, syncCalls, bridge, alerts, launched, keychain, options });
    }, options);
  }, chatDb);
}

/** The app as linked for a pause, its keychain, its launch options, and the stand-in for the system's power notices. */
type Paused = { launched: LaunchedApp; keychain: TestKeychain; options: { messageSync: MessageSyncPaths }; power: EventEmitter };
/** A pause's steps: what runs while the app is paused, and what runs once it resumes (given when it resumed). */
type PauseSteps = { whilePaused(): Promise<void>; resumed(resumedAtMs: number): Promise<void> };
/**
 * A stop and start's steps: a pause's, with the restarted app given to what runs once it resumes, and to what runs
 * before it starts (e.g. what starts watching on it, F007).
 */
type RestartSteps = {
  whilePaused(): Promise<void>;
  beforeStart?(restarted: LaunchedApp): void;
  resumed(resumedAtMs: number, restarted: LaunchedApp): Promise<void>;
};

/** The Mac sleeps: the app gets the system suspend notice, and wakes with the resume notice. */
export async function sleepAndWake({ power }: Pick<Paused, 'power'>, { whilePaused, resumed }: PauseSteps): Promise<void> {
  power.emit('suspend');
  await whilePaused();
  const resumedAtMs = Date.now();
  power.emit('resume');
  await resumed(resumedAtMs);
}

/** The app's main process is stopped, and started again on the same keychain and Mac. */
export async function stopAndStart(
  { launched, keychain, options }: Omit<Paused, 'power'>,
  { whilePaused, beforeStart, resumed }: RestartSteps,
): Promise<void> {
  await launched.app.stop();
  await whilePaused();
  await withRestartedApp(
    keychain,
    async (restarted) => {
      beforeStart?.(restarted);
      const resumedAtMs = Date.now();
      await restarted.app.start();
      await resumed(resumedAtMs, restarted);
    },
    options,
  );
}

/** Ten seconds after the restarted app's menu shows "Linked" again (the spec's wait before a check that nothing changed). */
export async function tenSecondsAfterLinked({ app }: LaunchedApp): Promise<void> {
  await waitForMenuLines(app, ['Linked']);
  await delay(AFTER_LINKED_MS);
}

/**
 * Sets the app's saved watermark back to `to` (as if the app stopped after the bridge stored a pass but before it saved
 * the watermark), once it is checked to hold `expected`, keeping its other fields (the bridge it belongs to) and saving
 * with it the Messages ID of the fixture chat.db's row at `to` (F007), the pair the app saves together. The app must be
 * stopped.
 */
export function rewindWatermark({ messageSync }: { messageSync: MessageSyncPaths }, { expected, to }: { expected: number; to: number }): void {
  const { path, saved } = savedWatermark(messageSync);
  expect(saved.rowid).toBe(expected);
  const chatDb = new ChatDb(join(messageSync.messagesDir, 'chat.db'));
  try {
    writeFileSync(path, JSON.stringify({ ...saved, rowid: to, watermarkMessagesId: chatDb.guidAt(to) }));
  } finally {
    chatDb.close();
  }
}

/**
 * What a first start finds in place of the app's watermark file: a file from F005 or none (F006 TS016), or a file from
 * F006 (F007 TS003).
 */
export type WatermarkReplacement = 'from F005' | 'from F006' | 'none';

/**
 * Replaces the app's saved watermark file, once it is checked to hold a change cursor: with the file F005 wrote (the
 * same bridge and ROWID only: no change cursor, and none of F007's load fields), the file F006 wrote (the same bridge,
 * ROWID and change cursor, and none of F007's load fields), or with no file. Returns the replacement file's ROWID
 * (undefined for no file). The app must be stopped.
 */
export function replaceWatermark({ messageSync }: { messageSync: MessageSyncPaths }, by: WatermarkReplacement): number | undefined {
  const { path, saved } = savedWatermark(messageSync);
  const { baseUrl, rowid, changedAt } = saved;
  expect(changedAt).toEqual(expect.any(Number));
  if (by === 'none') {
    rmSync(path);
    return undefined;
  }
  writeFileSync(path, JSON.stringify(by === 'from F006' ? { baseUrl, rowid, changedAt } : { baseUrl, rowid }));
  return rowid;
}

// The app's watermark file and what it holds.
function savedWatermark(messageSync: MessageSyncPaths): { path: string; saved: { baseUrl: string; rowid: number; changedAt?: number } } {
  const path = join(messageSync.userDataDir, WATERMARK_FILE);
  return { path, saved: JSON.parse(readFileSync(path, 'utf8')) as { baseUrl: string; rowid: number; changedAt?: number } };
}

// Whether a bridge call to this path is a sync call: any tRPC call but a settings one.
function isSyncCallPath(pathname: string): boolean {
  return pathname.startsWith(TRPC_PATH_PREFIX) && !pathname.startsWith(SETTINGS_PATH_PREFIX);
}

/** Records each sync call the app makes through this stand-in, in order. */
function recordSyncCalls(bridge: SwitchableBridge): SyncCallRecord {
  const calls: SyncCall[] = [];
  let script: SyncCallScript = () => undefined;
  let scriptedFrom = 0;
  async function recordingFetch(url: string | URL, init?: RequestInit): Promise<Response> {
    if (!isSyncCallPath(new URL(url).pathname)) return bridge.fetch(url, init);
    const body = String(init?.body ?? '');
    const authorization = new Headers(init?.headers).get('authorization') ?? undefined;
    const procedure = new URL(url).pathname.slice(TRPC_PATH_PREFIX.length);
    const call: SyncCall = { atMs: Date.now(), procedure, body, bytes: Buffer.byteLength(body), rowids: carriedRowids(body), authorization, status: undefined, answer: undefined, answeredAtMs: undefined };
    const scripted = script(calls.push(call) - 1 - scriptedFrom, call);
    if (scripted === HELD) return abandoned(init?.signal);
    const answer = typeof scripted === 'number' ? new Response(null, { status: scripted }) : await bridge.fetch(url, init);
    if (scripted !== undefined && typeof scripted !== 'number') await keptUntilReleased(scripted, init?.signal);
    call.answer = await answer.clone().text();
    call.status = answer.status;
    call.answeredAtMs = Date.now();
    return answer;
  }
  function answerWith(next: SyncCallScript): void {
    script = next;
    scriptedFrom = calls.length;
  }
  return { fetch: recordingFetch, calls, answerWith };
}

// A held call's answer: none; it rejects, as fetch does, once the app aborts the call.
function abandoned(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
}

// Keeps a call's answer until the hold is released, or rejects once the app abandons the call.
async function keptUntilReleased(hold: HeldAnswer, signal: AbortSignal | null | undefined): Promise<void> {
  hold.held();
  await Promise.race([hold.released, abandoned(signal)]);
}

/** A hold on one sync call's answer (HeldAnswer), with when the stand-in starts keeping it and its release. */
function holdAnswer(): AnswerHold {
  let held = (): void => {};
  let release = (): void => {};
  const reached = new Promise<void>((resolve) => (held = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  return { hold: { held, released }, reached, release };
}

/** Has the stand-in keep the bridge's answer to the app's nth call of this procedure from now on, until it is released. */
export function holdNthAnswer(syncCalls: SyncCallRecord, procedure: string, nth: number): AnswerHold {
  const answer = holdAnswer();
  let made = 0;
  syncCalls.answerWith((_index, call) => (call.procedure === procedure && ++made === nth ? answer.hold : undefined));
  return answer;
}

/**
 * Has the stand-in answer every sync call of the app's with this answer (an HTTP status, or HELD) from its nth call of
 * this procedure from now on (F007's "from the rebuild's <n>th <kind> call on"); the calls before it pass on.
 */
export function answerFromNth(syncCalls: SyncCallRecord, procedure: string, nth: number, answer: number | typeof HELD): void {
  let made = 0;
  syncCalls.answerWith((_index, call) => {
    if (call.procedure === procedure) made += 1;
    return made >= nth ? answer : undefined;
  });
}

// The ROWIDs of the messages a sync call's body carries (sync.pushMessages' input, as the app's tRPC client sends it;
// a wipe call carries no body).
function carriedRowids(body: string): number[] {
  if (body === '') return [];
  const input = JSON.parse(body) as { messages?: { rowid?: unknown }[] };
  return (input.messages ?? []).map(({ rowid }) => Number(rowid));
}

/**
 * The app's test token: its access token from the Keychain item (read while still live), re-signed to outlast the
 * scenario.
 */
export async function appTestToken(keychain: TestKeychain): Promise<string> {
  return longLivedCopy((await storedTokens(keychain)).access_token, TEST_TOKEN_LIFETIME_S);
}

/** The credential the app's own sync call carries: its test token, at the bridge's API version. */
export async function appTestCredential(keychain: TestKeychain): Promise<SyncCredential> {
  return { accessToken: await appTestToken(keychain), apiVersion: String(API_VERSION) };
}

/**
 * Sends this sync.pushMessages body (or this procedure's, e.g. a sync.wipe call's empty one) straight to the bridge's
 * public address, as the app's tRPC client does, with this credential.
 */
export function sendSyncCall({ accessToken, apiVersion }: SyncCredential, body: string, procedure = PUSH_PROCEDURE): Promise<Response> {
  return fetch(new URL(`${TRPC_PATH_PREFIX}${procedure}`, PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [API_VERSION_HEADER]: apiVersion, ...(accessToken && { authorization: `Bearer ${accessToken}` }) },
    body,
  });
}

/**
 * Checks the bridge's log since `logOffset` holds no "sync pushed" line for this refused sync call (read once it holds
 * the call's request line, with the status it was answered with); gives back that log, for the caller's own search.
 */
export function expectNotPushed(logOffset: number, response: Response): Promise<string> {
  return bridgeLogLinesWithin(logOffset, (lines) => {
    expect(lines).toContainEqual(expect.stringContaining(`http POST ${SYNC_CALL_PATH} ${response.status} `));
    expect(lines.filter((line) => line.includes(SYNC_PUSHED_PREFIX))).toEqual([]);
    return lines.join('\n');
  });
}

// The app's line for a confirmed sync call: the ROWID range it covers, its counts, and its duration.
const PUSHED_LINE = /^message sync pushed rows (\d+)-(\d+): ((?:\w+=\d+ )+)in \d+ms$/;

/** A confirmed sync call's line in the app's log: the ROWID range it covers and its counts, by name. */
export type PushedLine = { first: number; last: number; counts: Record<string, number> };

/** The app's lines for confirmed sync calls. */
export function pushedLines(logs: string[]): PushedLine[] {
  return logs.flatMap((line) => {
    const match = PUSHED_LINE.exec(line);
    if (match === null) return [];
    const counts = Object.fromEntries((match[3] as string).trim().split(' ').map((count) => count.split('=')).map(([name, value]) => [name, Number(value)]));
    return [{ first: Number(match[1]), last: Number(match[2]), counts }];
  });
}

/** Whether this sync call or log line's counts carry updates or reactions (the calls that carry changes). */
export function carriesChanges({ updates = 0, reactions = 0 }: Record<string, number>): boolean {
  return updates > 0 || reactions > 0;
}

/** The counts a sync call's body carries, by name. */
export function carriedCounts({ body }: SyncCall): { updates: number; reactions: number } {
  const input = JSON.parse(body) as { updates?: unknown[]; reactions?: unknown[] };
  return { updates: input.updates?.length ?? 0, reactions: input.reactions?.length ?? 0 };
}

/** The counts a sync call was answered with, by name (the procedure's result, in the envelope { result: { data } }). */
export function answeredCounts({ answer }: SyncCall): Record<string, number> {
  return (JSON.parse(answer ?? '{}') as { result?: { data?: Record<string, number> } }).result?.data ?? {};
}

/** The sync calls among these that the bridge answered and whose bodies carried updates or reactions. */
export function answeredChangeCalls(calls: SyncCall[]): SyncCall[] {
  return calls.filter((call) => call.status === ANSWERED_STATUS && carriesChanges(carriedCounts(call)));
}

/** The total of one count over these lines' counts. */
export function total(counts: Record<string, number>[], name: string): number {
  return counts.reduce((sum, count) => sum + (count[name] ?? 0), 0);
}

/**
 * Sends the body of the app's last recorded sync call to the bridge again, unchanged, with this credential, and checks
 * the bridge accepts it; gives back that call, for the caller's own check on what it carried.
 */
export async function resendLastSyncCall({ calls }: Pick<SyncCallRecord, 'calls'>, credential: SyncCredential): Promise<SyncCall | undefined> {
  const last = calls.at(-1);
  const response = await sendSyncCall(credential, last?.body ?? '');
  expect(response.status).toBe(ANSWERED_STATUS);
  return last;
}

/** How a sentinel sync call varies: its message count, text length, service, Messages IDs and (F008) attachments. */
type SentinelCallOptions = { messages?: number; textLength?: number; service?: string; messageGuid?: () => string; attachments?: (s: Sentinels) => object[] };

/**
 * The well-formed sync call's shape with sentinel texts, handles, names and Messages IDs: its message repeated
 * `messages` times, varied as given, and (F008) carrying the attachments given.
 */
export function sentinelSyncCall(
  s: Sentinels,
  { messages = 1, textLength = SENTINEL_LENGTH, service = 'iMessage', messageGuid = () => s.next(), attachments }: SentinelCallOptions = {},
): { messages: object[]; chats: object[] } {
  const call = wellFormedSyncCall();
  const handle = s.next();
  const chatGuid = `iMessage;-;${handle}`;
  return {
    messages: call.messages.flatMap((message) =>
      Array.from({ length: messages }, (_, index) => ({
        ...message,
        messageGuid: messageGuid(),
        chatGuid,
        rowid: message.rowid + index,
        senderHandle: handle,
        senderName: s.next(),
        service,
        text: s.text(textLength),
        ...(attachments === undefined ? {} : { attachments: attachments(s) }),
      })),
    ),
    chats: call.chats.map((chat) => ({ ...chat, chatGuid, displayName: s.next(), participants: [{ handle, name: s.next() }], participantHandles: [handle] })),
  };
}

/**
 * A sync call of one new message (with this text) in a new one-to-one chat, as the app builds them from chat.db's rows.
 */
export function wellFormedSyncCall(text = 'A refused text'): PushMessagesInput {
  const handle = randomPhone();
  const chatGuid = `iMessage;-;${handle}`;
  const sentAt = Date.now();
  return {
    messages: [
      {
        messageGuid: randomUUID().toUpperCase(),
        chatGuid,
        rowid: randomInt(1_000_000, 2_000_000),
        isFromMe: false,
        senderHandle: handle,
        senderName: null,
        service: 'iMessage',
        text,
        isOtp: false,
        sentAt,
        deliveredAt: null,
        readAt: null,
        error: 0,
      },
    ],
    chats: [{ chatGuid, service: 'iMessage', isGroup: false, displayName: null, participants: [{ handle, name: null }], participantHandles: [handle], lastMessageAt: sentAt }],
  };
}
