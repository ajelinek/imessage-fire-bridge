// Sending one text through Messages (F012), shared by the app's sender (sender.ts) and the owner-run script
// (scripts/send-for-real.mjs), so nothing here depends on the bridge or Electron: where a send goes (a chat by its GUID,
// a handle's existing one-to-one chat, or else the handle as a participant of the iMessage account), the AppleScript send
// (the text and the target reach osascript only as its argv, never inside the script), and the confirmation from chat.db
// (the owner's newest row in that chat, or in that handle's chats, sent since the send began, whose text hashes to the
// request's). A failed send names only osascript's exit status and AppleScript error number, never its argv or output.
// F013: a send the bridge says goes by SMS is sent to the handle as a participant of the SMS account, and a row on RCS is
// matched as RCS. F014: an SMS send to a handle with an SMS chat goes to that chat; a handle with no chat whose previous
// attempt went as a participant (or in a new conversation) and failed is sent in a new conversation (ui): unless the
// screen is locked, open shows an imessage: or sms: URL with the text and osascript presses Return in Messages through
// System Events (Accessibility permission) once it has verified Messages shows that conversation. Also the script's
// argument check, with its forced method. F015: a one-shot look in chat.db for a request's sent row (findSentRow), a
// clean one before an errored one, for crash recovery. F024: the AppleScript error number's parsing is shared with the
// permissions check's Automation probe. Nothing here logs.
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { normalizedSendText, normalizeRecipient, textHash, type Recipient, type SendService } from '../../function/src/api-contract.js';
import type { ChatDb, ChatDbRow } from './chat-db.js';
import type { RunProcess } from './keychain.js';
import { rowBody } from './sync-payload.js';

/**
 * How a text is sent: to a chat by its GUID, to a handle as a participant of the iMessage (or SMS) account, or to a
 * handle in a new conversation (ui, F014).
 */
export type SendMethod = 'chat' | 'participant' | 'ui';
/**
 * Where a text goes: the method and its target (a chat GUID for chat, a handle for participant and ui), and for a
 * handle the service, iMessage unless SMS (F013).
 */
export type SendTarget = { method: SendMethod; target: string; service?: SendService };
/**
 * Why a new-conversation send (F014) did not run: the screen is locked, Accessibility is off, or Messages' front window
 * could not be verified as that conversation, so Return was not pressed (ui_unverified).
 */
export type SendFailureReason = 'screen_locked' | 'accessibility_denied' | 'ui_unverified';
/**
 * What osascript made of a send: done, or failed with a short note that quotes nothing of the send, and for a
 * new-conversation send that could not run, why.
 */
export type SendResult = { ok: true } | { ok: false; error: string; reason?: SendFailureReason };
/** The owner's chat.db row a send was confirmed by: its Messages ID, its error column and its service. */
export type SentMatch = { messageGuid: string; error: number; service: SendService | 'RCS' };
/** How long a confirmation waits for the sent row, how often it reads chat.db meanwhile, and what ends it early. */
export type ConfirmTimings = { graceMs?: number; pollMs?: number; now?: () => number; signal?: AbortSignal };
/** One send and its confirmation: when the send began (epoch ms), osascript's result, and the row found, if any. */
export type SendAttempt = { at: number; sent: SendResult; match?: SentMatch };
/** The owner-run script's arguments: the recipient and text to send, and the method it forces, or why it refuses. */
export type SendArgs = { ok: true; to: string; text: string; method?: SendMethod } | { ok: false; error: string };

export const OSASCRIPT = '/usr/bin/osascript';
export const IOREG = '/usr/sbin/ioreg';
export const OPEN = '/usr/bin/open';
/** How long a send waits for its row in chat.db before it counts as unmatched, and how often it looks (F013/F015 refine). */
const CONFIRM_GRACE_MS = 60_000;
const CONFIRM_POLL_MS = 2_000;
// A sent row's date may trail the send's start by this much (chat.db's own clock rounding).
const SENT_SKEW_MS = 2_000;
// The AppleScript forms (proved by the F000 spike): item 1 of argv is the text, item 2 the target. A participant
// send goes through the account of its service (a constant here, never input).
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
// The verify-then-press form: argv is the wait in seconds for the conversation open showed, the handle and the text.
// Return is pressed only when Messages is frontmost and its front window holds a focused element whose value is exactly
// the text and another element naming the handle; anything else, or any error but Accessibility's, raises
// UNVERIFIED_ERROR_NUMBER, pressing nothing.
const UNVERIFIED_ERROR_NUMBER = '9001';
const VERIFY_THEN_PRESS_SCRIPT = `on run argv
  delay ((item 1 of argv) as number)
  tell application "Messages" to activate
  try
    set verified to my conversationShown(item 2 of argv, item 3 of argv)
  on error errorMessage number errorNumber
    if errorNumber is -25211 or errorMessage contains "assistive access" then error errorMessage number errorNumber
    set verified to false
  end try
  if not verified then error "The new conversation could not be verified." number ${UNVERIFIED_ERROR_NUMBER}
  tell application "System Events" to keystroke return
end run

on conversationShown(wantedHandle, wantedText)
  set composeFound to false
  set recipientFound to false
  tell application "System Events" to tell process "Messages"
    if not frontmost then return false
    repeat with anElement in (entire contents of front window)
      set isFocused to false
      try
        set isFocused to (value of attribute "AXFocused" of anElement) is true
      end try
      try
        if isFocused then
          considering case
            if (value of anElement as text) is wantedText then set composeFound to true
          end considering
        else if ((value of anElement as text) & " " & (name of anElement as text) & " " & (description of anElement as text)) contains wantedHandle then
          set recipientFound to true
        end if
      end try
    end repeat
  end tell
  return composeFound and recipientFound
end conversationShown`;
const PRESS_RETURN_DELAY_SECONDS = '3';
// The console session's registry entry as a plist; its CGSSessionScreenIsLocked key is true while the screen is locked
// (absent otherwise).
const IOREG_ARGS = ['-n', 'Root', '-d1', '-a'];
const SCREEN_LOCKED = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\s*\/>/;
const URL_SCHEMES: Record<SendService, string> = { iMessage: 'imessage', SMS: 'sms' };
// osascript ends a script error's message with its AppleScript error number, e.g. "... (-1728)".
const APPLESCRIPT_ERROR_NUMBER = /\((-?\d+)\)\s*$/;
// How System Events refuses a keystroke without Accessibility permission: errAEEventNotPermitted (-1719) or
// kAXErrorAPIDisabled (-25211), or its message.
const NO_ASSISTIVE_ACCESS_NUMBERS = new Set(['-1719', '-25211']);
const NO_ASSISTIVE_ACCESS_MESSAGE = 'not allowed assistive access';
const SEND_METHODS: readonly SendMethod[] = ['chat', 'participant', 'ui'];
// The previous attempts after which a handle with no chat is sent in a new conversation.
const ESCALATES_TO_UI: ReadonlySet<SendMethod | null> = new Set(['participant', 'ui']);
export const SEND_USAGE = 'usage: pnpm --dir packages/daemon send:real -- --to <handle or chat GUID> --text <text> [--method chat|participant|ui] --yes';

/**
 * Where a send to `to` goes: a chat GUID by the chat method; a send to a handle with a one-to-one chat in chat.db by the
 * chat method to that chat (by iMessage its iMessage chat first, by SMS, F014, its SMS chat only); any other handle (by
 * SMS, F013, the SMS account's) by the participant method, or in a new conversation (ui, F014) once the request's previous attempt, by `lastMethod`,
 * went as a participant or in a new conversation (and failed, as every attempt before a claim did). Throws for a
 * recipient that is no handle or chat GUID (the bridge never queues one).
 */
export function resolveSendTarget(chatDb: ChatDb, to: string, service: SendService = 'iMessage', lastMethod: SendMethod | null = null): SendTarget {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'chat') return { method: 'chat', target: recipient.chatGuid };
  if (recipient.kind === 'invalid') throw new Error('the recipient is no handle or chat GUID');
  const chatGuid = chatDb.oneToOneChat(recipient.handle, service === 'SMS' ? service : undefined);
  if (chatGuid !== undefined) return { method: 'chat', target: chatGuid };
  return handleTarget(recipient.handle, service, lastMethod);
}

// A send to a handle with no chat: as a participant, or in a new conversation after a participant or ui attempt.
function handleTarget(handle: string, service: SendService, lastMethod: SendMethod | null): SendTarget {
  const method = ESCALATES_TO_UI.has(lastMethod) ? 'ui' : 'participant';
  return service === 'SMS' ? { method, target: handle, service } : { method, target: handle };
}

/**
 * Where the owner-run script's send to `to` goes by the method it forces: by chat, a chat GUID or a handle's one-to-one
 * chat; by participant or ui, the handle (parseSendArgs refuses a chat GUID for them). Throws when there is no such chat.
 */
export function forcedSendTarget(chatDb: ChatDb, to: string, method: SendMethod): SendTarget {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'invalid') throw new Error('the recipient is no handle or chat GUID');
  if (recipient.kind === 'chat') return { method: 'chat', target: recipient.chatGuid };
  if (method !== 'chat') return { method, target: recipient.handle };
  const chatGuid = chatDb.oneToOneChat(recipient.handle);
  if (chatGuid === undefined) throw new Error('there is no one-to-one chat with this handle in chat.db');
  return { method, target: chatGuid };
}

/**
 * The URL open shows a new conversation by: imessage: (or sms:), the handle, and the text as its body, both URL-encoded
 * except the handle's "+" and "@", which stay literal as in the schemes' documented forms (sms:+15551234567,
 * imessage:user@example.com).
 */
export function newConversationUrl(service: SendService, handle: string, text: string): string {
  const literalHandle = encodeURIComponent(handle).replace(/%2B/g, '+').replace(/%40/g, '@');
  return `${URL_SCHEMES[service]}:${literalHandle}?body=${encodeURIComponent(text)}`;
}

/**
 * Sends the text through Messages by osascript, the text and target as its argv after "--" (so a text starting with "-"
 * is never read as an osascript option), or for the ui method in a new conversation (sendInNewConversation); resolves
 * with what osascript made of it.
 */
export async function sendViaMessages(run: RunProcess, { method, target, service = 'iMessage', text }: SendTarget & { text: string }): Promise<SendResult> {
  if (method === 'ui') return sendInNewConversation(run, service, target, text);
  const script = method === 'chat' ? CHAT_SCRIPT : PARTICIPANT_SCRIPTS[service];
  const { failure } = await runChecked(run, OSASCRIPT, ['-e', script, '--', text, target]);
  return failure === undefined ? { ok: true } : { ok: false, error: failure.error };
}

/**
 * A new-conversation send (F014), each step through the runner, argv only: nothing while the screen is locked
 * (screen_locked); else open shows the conversation by its URL, with the normalized text (normalizedSendText), and
 * osascript, after a delay, presses Return only once Messages is verified to show that conversation (the delay, handle
 * and text its argv after "--"), else ui_unverified; System Events refusing it is accessibility_denied.
 */
async function sendInNewConversation(run: RunProcess, service: SendService, handle: string, text: string): Promise<SendResult> {
  if (await screenLocked(run)) return { ok: false, error: 'screen locked', reason: 'screen_locked' };
  const shownText = normalizedSendText(text);
  const opened = await runChecked(run, OPEN, [newConversationUrl(service, handle, shownText)]);
  if (opened.failure !== undefined) return { ok: false, error: opened.failure.error };
  const { failure } = await runChecked(run, OSASCRIPT, ['-e', VERIFY_THEN_PRESS_SCRIPT, '--', PRESS_RETURN_DELAY_SECONDS, handle, shownText]);
  if (failure === undefined) return { ok: true };
  const reason = pressFailureReason(failure);
  return reason === undefined ? { ok: false, error: failure.error } : { ok: false, error: failure.error, reason };
}

// Why the verify-then-press script failed, when it is one the owner can act on: Accessibility off, or the conversation
// not verified (Return not pressed).
function pressFailureReason({ errorNumber, noAssistiveAccess }: { errorNumber?: string; noAssistiveAccess: boolean }): SendFailureReason | undefined {
  if (noAssistiveAccess) return 'accessibility_denied';
  return errorNumber === UNVERIFIED_ERROR_NUMBER ? 'ui_unverified' : undefined;
}

// Whether ioreg says the console session's screen is locked. An answer that cannot be read (ioreg failed, or no such
// key) counts as unlocked, so the send goes ahead: on a locked screen nothing is sent, and its confirmation finds no row.
async function screenLocked(run: RunProcess): Promise<boolean> {
  try {
    const { status, stdout } = await run(IOREG, IOREG_ARGS, '');
    return status === 0 && SCREEN_LOCKED.test(stdout);
  } catch {
    return false;
  }
}

// Runs the command; a failure is a short note naming only its exit status and, for osascript, its AppleScript error
// number (never its argv or output), with that number and whether it is System Events refusing for want of
// Accessibility permission.
async function runChecked(run: RunProcess, command: string, args: string[]): Promise<{ failure?: { error: string; errorNumber?: string; noAssistiveAccess: boolean } }> {
  const name = basename(command);
  try {
    const { status, stderr } = await run(command, args, '');
    if (status === 0) return {};
    const { errorNumber, noAssistiveAccess } = command === OSASCRIPT ? appleScriptError(stderr) : { noAssistiveAccess: false };
    if (errorNumber === undefined) return { failure: { error: `${name} exit ${status ?? '-'}`, noAssistiveAccess } };
    return { failure: { error: `${name} exit ${status ?? '-'} (${errorNumber})`, errorNumber, noAssistiveAccess } };
  } catch (error) {
    return { failure: { error: `${name} did not run: ${String((error as { code?: unknown }).code ?? 'error')}`, noAssistiveAccess: false } };
  }
}

/** The AppleScript error number osascript's stderr ends a script error with (F024's Automation probe reads it too); undefined for none. */
export function appleScriptErrorNumber(stderr: string): string | undefined {
  return APPLESCRIPT_ERROR_NUMBER.exec(stderr.trim())?.[1];
}

// What osascript's stderr says of a script error: its AppleScript error number, if any, and whether it is System Events
// refusing for want of Accessibility permission. Only osascript's: another command's stderr may echo its argv (open's URL).
function appleScriptError(stderr: string): { errorNumber?: string; noAssistiveAccess: boolean } {
  const errorNumber = appleScriptErrorNumber(stderr);
  const noAssistiveAccess = (errorNumber !== undefined && NO_ASSISTIVE_ACCESS_NUMBERS.has(errorNumber)) || stderr.includes(NO_ASSISTIVE_ACCESS_MESSAGE);
  return { errorNumber, noAssistiveAccess };
}

/**
 * The owner's newest row in the target chat (chat method) or in the target handle's chats (participant and ui), sent at
 * or after `since`, whose text hashes to `textHash`, read again every pollMs until graceMs have passed; undefined when
 * none appeared. Rejects with the signal's reason once it is aborted.
 */
export async function confirmSent(chatDb: ChatDb, request: SendTarget & { textHash: string; since: number } & ConfirmTimings): Promise<SentMatch | undefined> {
  const { method, target, since, graceMs = CONFIRM_GRACE_MS, pollMs = CONFIRM_POLL_MS, now = Date.now, signal } = request;
  const where = method === 'chat' ? { chatGuid: target } : { handle: target };
  const deadline = now() + graceMs;
  for (;;) {
    signal?.throwIfAborted();
    const [match] = await matchingRows(chatDb.sentRowsSince(where, since - SENT_SKEW_MS), request.textHash);
    const left = deadline - now();
    if (match !== undefined || left <= 0) return match;
    await delay(Math.min(pollMs, left), undefined, { signal });
  }
}

/**
 * The owner's row to `to` (in the chat with that GUID, or in any chat with that handle) sent at or after `since`, whose
 * text hashes to `textHash`, read once (F015): the newest with no send error, else the newest with one, so a text sent
 * cleanly is never taken for a failed one; undefined when there is none (or `to` is no handle or chat GUID).
 */
export async function findSentRow(chatDb: ChatDb, { to, textHash: hash, since }: { to: string; textHash: string; since: number }): Promise<SentMatch | undefined> {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'invalid') return undefined;
  const where = recipient.kind === 'chat' ? { chatGuid: recipient.chatGuid } : { handle: recipient.handle };
  const matches = await matchingRows(chatDb.sentRowsSince(where, since - SENT_SKEW_MS), hash);
  return matches.find(({ error }) => error === 0) ?? matches[0];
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
 * The owner-run script's arguments (a leading "--" from pnpm dropped): --to, a handle or chat GUID, --text, --method
 * (F014), optional, the method to force (participant and ui only to a handle), and --yes, the owner's go-ahead to send a
 * real text; anything missing, unknown or not a recipient refuses with why.
 */
export function parseSendArgs(args: readonly string[]): SendArgs {
  const values = sendOptions(args);
  if (values === undefined) return refusal('unknown or malformed arguments');
  const { to, text, yes } = values;
  if (!to?.trim() || !text?.trim()) return refusal('--to and --text are both required');
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'invalid') return refusal('--to is no handle or chat GUID');
  const forced = forcedMethod(recipient, values.method);
  if ('why' in forced) return refusal(forced.why);
  if (yes !== true) return refusal('add --yes to send a real text');
  return { ok: true, to, text, ...forced };
}

// The script's options, undefined when one is unknown or malformed.
function sendOptions(args: readonly string[]): { to?: string; text?: string; method?: string; yes?: boolean } | undefined {
  const options = { to: { type: 'string' }, text: { type: 'string' }, method: { type: 'string' }, yes: { type: 'boolean' } } as const;
  try {
    return parseArgs({ args: args[0] === '--' ? args.slice(1) : [...args], options, strict: true }).values;
  } catch {
    return undefined;
  }
}

// The method --method forces (none when it is not given), or why it is refused: no method, or one that needs a handle.
function forcedMethod(recipient: Recipient, method: string | undefined): { method?: SendMethod } | { why: string } {
  if (method === undefined) return {};
  if (!isSendMethod(method)) return { why: '--method is chat, participant or ui' };
  return recipient.kind === 'chat' && method !== 'chat' ? { why: `--method ${method} needs a handle for --to` } : { method };
}

function isSendMethod(value: string): value is SendMethod {
  return (SEND_METHODS as readonly string[]).includes(value);
}

// The script's refusal: why, then its usage.
function refusal(why: string): SendArgs {
  return { ok: false, error: `refusing: ${why}\n${SEND_USAGE}` };
}

// Those of these rows (newest first) whose body, as the sync reads it (rowBody), hashes to the request's, in order.
async function matchingRows(rows: ChatDbRow[], hash: string): Promise<SentMatch[]> {
  const matches: SentMatch[] = [];
  for (const row of rows) {
    const text = rowBody(row);
    if (text !== null && (await textHash(text)) === hash) matches.push({ messageGuid: row.guid, error: row.error, service: serviceOf(row) });
  }
  return matches;
}

// SMS or RCS when the row or its chat says so (the row first); iMessage otherwise.
function serviceOf({ service, chatService }: ChatDbRow): SentMatch['service'] {
  for (const named of [service, chatService]) if (named === 'SMS' || named === 'RCS') return named;
  return 'iMessage';
}
