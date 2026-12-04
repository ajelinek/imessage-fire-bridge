// Sending one text through Messages (F012), shared by the app's sender (sender.ts) and the owner-run script
// (scripts/send-for-real.mjs), so nothing here depends on the bridge or Electron: where a send goes (a chat by its GUID,
// a handle's existing one-to-one chat, or else the handle as a participant of the iMessage account), the AppleScript send
// (the text and the target reach osascript only as its argv, never inside the script), and the confirmation from chat.db
// (the owner's newest row in that chat, or in that handle's chats, sent since the send began, whose text hashes to the
// request's). A failed send names only osascript's exit status and AppleScript error number, never its argv or output.
// F013: a send the bridge says goes by SMS is sent to the handle as a participant of the SMS account, and a row on RCS is
// matched as RCS. Also the script's argument check. Nothing here logs.
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { normalizeRecipient, textHash, type SendService } from '../../function/src/api-contract.js';
import type { ChatDb, ChatDbRow } from './chat-db.js';
import type { RunProcess } from './keychain.js';
import { rowBody } from './sync-payload.js';

/** How a text is sent: to a chat by its GUID, or to a handle as a participant of the iMessage (or SMS) account. */
export type SendMethod = 'chat' | 'participant';
/**
 * Where a text goes: the method and its target (a chat GUID for chat, a handle for participant), and for a participant
 * the account's service, iMessage unless SMS (F013).
 */
export type SendTarget = { method: SendMethod; target: string; service?: SendService };
/** What osascript made of a send: done, or failed with a short note that quotes nothing of the send. */
export type SendResult = { ok: true } | { ok: false; error: string };
/** The owner's chat.db row a send was confirmed by: its Messages ID, its error column and its service. */
export type SentMatch = { messageGuid: string; error: number; service: SendService | 'RCS' };
/** How long a confirmation waits for the sent row, how often it reads chat.db meanwhile, and what ends it early. */
export type ConfirmTimings = { graceMs?: number; pollMs?: number; now?: () => number; signal?: AbortSignal };
/** One send and its confirmation: when the send began (epoch ms), osascript's result, and the row found, if any. */
export type SendAttempt = { at: number; sent: SendResult; match?: SentMatch };
/** The owner-run script's arguments: the recipient and text to send, or why the script refuses to send. */
export type SendArgs = { ok: true; to: string; text: string } | { ok: false; error: string };

export const OSASCRIPT = '/usr/bin/osascript';
/** How long a send waits for its row in chat.db before it counts as unmatched, and how often it looks (F013/F015 refine). */
export const CONFIRM_GRACE_MS = 60_000;
export const CONFIRM_POLL_MS = 2_000;
// A sent row's date may trail the send's start by this much (chat.db's own clock rounding).
const SENT_SKEW_MS = 2_000;
// The spike's AppleScript forms (spike/src/scripts/mac/send-check.ts): item 1 of argv is the text, item 2 the target. A
// participant send goes through the account of its service (a constant here, never input).
const CHAT_SCRIPT = `on run argv
  tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)
end run`;
const participantScript = (service: SendService) => `on run argv
  tell application "Messages"
    set targetService to 1st account whose service type = ${service}
    send (item 1 of argv) to participant (item 2 of argv) of targetService
  end tell
end run`;
const PARTICIPANT_SCRIPTS: Record<SendService, string> = { iMessage: participantScript('iMessage'), SMS: participantScript('SMS') };
// osascript ends a script error's message with its AppleScript error number, e.g. "... (-1728)".
const APPLESCRIPT_ERROR_NUMBER = /\((-?\d+)\)\s*$/;
export const SEND_USAGE = 'usage: pnpm --dir packages/daemon send:real -- --to <handle or chat GUID> --text <text> --yes';

/**
 * Where a send to `to` goes: a chat GUID by the chat method; a handle by SMS as a participant of the SMS account (F013);
 * a handle with a one-to-one chat in chat.db by the chat method to that chat (its iMessage chat first); any other handle
 * by the participant method. Throws for a recipient that is no handle or chat GUID (the bridge never queues one).
 */
export function resolveSendTarget(chatDb: ChatDb, to: string, service: SendService = 'iMessage'): SendTarget {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'chat') return { method: 'chat', target: recipient.chatGuid };
  if (recipient.kind === 'invalid') throw new Error('the recipient is no handle or chat GUID');
  if (service === 'SMS') return { method: 'participant', target: recipient.handle, service };
  const chatGuid = chatDb.oneToOneChat(recipient.handle);
  return chatGuid === undefined ? { method: 'participant', target: recipient.handle } : { method: 'chat', target: chatGuid };
}

/**
 * Sends the text through Messages by osascript, the text and target as its argv after "--" (so a text starting with "-"
 * is never read as an osascript option); resolves with what osascript made of it.
 */
export async function sendViaMessages(run: RunProcess, { method, target, service = 'iMessage', text }: SendTarget & { text: string }): Promise<SendResult> {
  const script = method === 'chat' ? CHAT_SCRIPT : PARTICIPANT_SCRIPTS[service];
  try {
    const { status, stderr } = await run(OSASCRIPT, ['-e', script, '--', text, target], '');
    if (status === 0) return { ok: true };
    const errorNumber = APPLESCRIPT_ERROR_NUMBER.exec(stderr.trim())?.[1];
    return { ok: false, error: `osascript exit ${status ?? '-'}${errorNumber === undefined ? '' : ` (${errorNumber})`}` };
  } catch (error) {
    return { ok: false, error: `osascript did not run: ${String((error as { code?: unknown }).code ?? 'error')}` };
  }
}

/**
 * The owner's newest row in the target chat (chat method) or in the target handle's chats (participant method), sent at
 * or after `since`, whose text hashes to `textHash`, read again every pollMs until graceMs have passed; undefined when
 * none appeared. Rejects with the signal's reason once it is aborted.
 */
export async function confirmSent(chatDb: ChatDb, request: SendTarget & { textHash: string; since: number } & ConfirmTimings): Promise<SentMatch | undefined> {
  const { method, target, since, graceMs = CONFIRM_GRACE_MS, pollMs = CONFIRM_POLL_MS, now = Date.now, signal } = request;
  const where = method === 'chat' ? { chatGuid: target } : { handle: target };
  const deadline = now() + graceMs;
  for (;;) {
    signal?.throwIfAborted();
    const match = await matchingRow(chatDb.sentRowsSince(where, since - SENT_SKEW_MS), request.textHash);
    const left = deadline - now();
    if (match !== undefined || left <= 0) return match;
    await delay(Math.min(pollMs, left), undefined, { signal });
  }
}

/**
 * The earliest a later send may start so that its confirmation cannot match a row an earlier confirmation, ended at
 * endedAt (epoch ms), could have seen: its window opens SENT_SKEW_MS before its start, so then past endedAt, and every
 * row that earlier confirmation could read was dated by endedAt.
 */
export function confirmWindowClearAt(endedAt: number): number {
  return endedAt + SENT_SKEW_MS + 1;
}

/** Sends the text to the target (unless the signal is aborted already) and, once osascript is done, confirms it from chat.db. */
export async function sendAndConfirm(
  chatDb: ChatDb,
  run: RunProcess,
  request: SendTarget & { text: string; textHash: string } & ConfirmTimings,
): Promise<SendAttempt> {
  request.signal?.throwIfAborted();
  const at = (request.now ?? Date.now)();
  const sent = await sendViaMessages(run, request);
  if (!sent.ok) return { at, sent };
  const match = await confirmSent(chatDb, { ...request, since: at });
  return match === undefined ? { at, sent } : { at, sent, match };
}

/**
 * The owner-run script's arguments (a leading "--" from pnpm dropped): --to, a handle or chat GUID, --text, and --yes,
 * the owner's go-ahead to send a real text; anything missing, unknown or not a recipient refuses with why.
 */
export function parseSendArgs(args: readonly string[]): SendArgs {
  let values: { to?: string; text?: string; yes?: boolean };
  try {
    const options = { to: { type: 'string' }, text: { type: 'string' }, yes: { type: 'boolean' } } as const;
    ({ values } = parseArgs({ args: args[0] === '--' ? args.slice(1) : [...args], options, strict: true }));
  } catch {
    return { ok: false, error: `refusing: unknown or malformed arguments\n${SEND_USAGE}` };
  }
  const { to, text, yes } = values;
  if (!to?.trim() || !text?.trim()) return { ok: false, error: `refusing: --to and --text are both required\n${SEND_USAGE}` };
  if (normalizeRecipient(to).kind === 'invalid') return { ok: false, error: `refusing: --to is no handle or chat GUID\n${SEND_USAGE}` };
  if (yes !== true) return { ok: false, error: `refusing: add --yes to send a real text\n${SEND_USAGE}` };
  return { ok: true, to, text };
}

// The first of these rows (newest first) whose body, as the sync reads it (rowBody), hashes to the request's.
async function matchingRow(rows: ChatDbRow[], hash: string): Promise<SentMatch | undefined> {
  for (const row of rows) {
    const text = rowBody(row);
    if (text !== null && (await textHash(text)) === hash) return { messageGuid: row.guid, error: row.error, service: serviceOf(row) };
  }
  return undefined;
}

// SMS or RCS when the row or its chat says so (the row first); iMessage otherwise.
function serviceOf({ service, chatService }: ChatDbRow): SentMatch['service'] {
  for (const named of [service, chatService]) if (named === 'SMS' || named === 'RCS') return named;
  return 'iMessage';
}
