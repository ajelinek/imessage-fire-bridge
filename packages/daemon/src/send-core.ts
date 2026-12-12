// Sending one text through Messages and confirming it from chat.db, shared by the app's sender and the owner-run script,
// so nothing here depends on the bridge or Electron. Security: the text and target reach osascript only as argv, never
// inside the script, and a failure names only the exit status and AppleScript error number. Nothing here logs.
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { normalizedSendText, normalizeRecipient, textHash, type Recipient, type SendService } from '../../function/src/api-contract.js';
import type { ChatDb, ChatDbRow } from './chat-db.js';
import type { RunProcess } from './keychain.js';
import { rowBody } from './sync-payload.js';

/** To a chat by its GUID, to a handle as a participant of the iMessage (or SMS) account, or in a new conversation (ui). */
export type SendMethod = 'chat' | 'participant' | 'ui';
/** The target is a chat GUID for chat, a handle for participant and ui; service defaults to iMessage. */
export type SendTarget = { method: SendMethod; target: string; service?: SendService };
/** Why a new-conversation send did not run; ui_unverified means Return was never pressed. */
export type SendFailureReason = 'screen_locked' | 'accessibility_denied' | 'ui_unverified';
/** A failure's error is a short note that quotes nothing of the send. */
export type SendResult = { ok: true } | { ok: false; error: string; reason?: SendFailureReason };
export type SentMatch = { messageGuid: string; error: number; service: SendService | 'RCS' };
export type ConfirmTimings = { graceMs?: number; pollMs?: number; now?: () => number; signal?: AbortSignal };
/** `at` is when the send began (epoch ms). */
export type SendAttempt = { at: number; sent: SendResult; match?: SentMatch };
export type SendArgs = { ok: true; to: string; text: string; method?: SendMethod } | { ok: false; error: string };

export const OSASCRIPT = '/usr/bin/osascript';
export const IOREG = '/usr/sbin/ioreg';
export const OPEN = '/usr/bin/open';
/** How long a send waits for its row in chat.db before it counts as unmatched, and how often it looks. */
const CONFIRM_GRACE_MS = 60_000;
const CONFIRM_POLL_MS = 2_000;
// A sent row's date may trail the send's start by this much (chat.db's own clock rounding).
const SENT_SKEW_MS = 2_000;
// item 1 of argv is the text, item 2 the target. The participant script's service is a constant here, never input.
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
// argv: the wait in seconds, the handle, the text. Return is pressed only when Messages' front window shows exactly that
// text focused and another element whose value is the whole handle (case aside, for emails); anything else (or any error
// but Accessibility's) raises UNVERIFIED_ERROR_NUMBER.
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
        else
          ignoring case
            if (value of anElement as text) is wantedHandle then set recipientFound to true
          end ignoring
        end if
      end try
    end repeat
  end tell
  return composeFound and recipientFound
end conversationShown`;
const PRESS_RETURN_DELAY_SECONDS = '3';
// The console session's plist; CGSSessionScreenIsLocked is true while the screen is locked (absent otherwise).
const IOREG_ARGS = ['-n', 'Root', '-d1', '-a'];
const SCREEN_LOCKED = /<key>CGSSessionScreenIsLocked<\/key>\s*<true\s*\/>/;
const URL_SCHEMES: Record<SendService, string> = { iMessage: 'imessage', SMS: 'sms' };
// osascript ends a script error's message with its AppleScript error number, e.g. "... (-1728)".
const APPLESCRIPT_ERROR_NUMBER = /\((-?\d+)\)\s*$/;
// System Events refusing a keystroke without Accessibility: errAEEventNotPermitted (-1719), kAXErrorAPIDisabled (-25211).
const NO_ASSISTIVE_ACCESS_NUMBERS = new Set(['-1719', '-25211']);
const NO_ASSISTIVE_ACCESS_MESSAGE = 'not allowed assistive access';
const SEND_METHODS: readonly SendMethod[] = ['chat', 'participant', 'ui'];
// The previous attempts after which a handle with no chat is sent in a new conversation.
const ESCALATES_TO_UI: ReadonlySet<SendMethod | null> = new Set(['participant', 'ui']);
export const SEND_USAGE = 'usage: pnpm --dir packages/daemon send:real -- --to <handle or chat GUID> --text <text> [--method chat|participant|ui] --yes';

/**
 * A chat GUID, or a handle's one-to-one chat (SMS uses its SMS chat only), goes by chat; any other handle goes as a
 * participant, escalating to a new conversation (ui) once `lastMethod` was participant or ui. A handle whose chat
 * attempt failed goes as a participant next: chat.db can hold a chat Messages' scripting can't get (-1728), such as
 * the owner's own number. Throws for an invalid recipient.
 */
export function resolveSendTarget(chatDb: ChatDb, to: string, service: SendService = 'iMessage', lastMethod: SendMethod | null = null): SendTarget {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'chat') return { method: 'chat', target: recipient.chatGuid };
  if (recipient.kind === 'invalid') throw new Error('the recipient is no handle or chat GUID');
  const chatGuid = lastMethod === 'chat' ? undefined : chatDb.oneToOneChat(recipient.handle, service === 'SMS' ? service : undefined);
  if (chatGuid !== undefined) return { method: 'chat', target: chatGuid };
  return handleTarget(recipient.handle, service, lastMethod);
}

function handleTarget(handle: string, service: SendService, lastMethod: SendMethod | null): SendTarget {
  const method = ESCALATES_TO_UI.has(lastMethod) ? 'ui' : 'participant';
  return service === 'SMS' ? { method, target: handle, service } : { method, target: handle };
}

/** The owner-run script's target for a forced method; throws when chat is forced and the handle has no one-to-one chat. */
export function forcedSendTarget(chatDb: ChatDb, to: string, method: SendMethod): SendTarget {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'invalid') throw new Error('the recipient is no handle or chat GUID');
  if (recipient.kind === 'chat') return { method: 'chat', target: recipient.chatGuid };
  if (method !== 'chat') return { method, target: recipient.handle };
  const chatGuid = chatDb.oneToOneChat(recipient.handle);
  if (chatGuid === undefined) throw new Error('there is no one-to-one chat with this handle in chat.db');
  return { method, target: chatGuid };
}

/** The handle's "+" and "@" stay literal, as in the schemes' documented forms (sms:+15551234567, imessage:user@example.com). */
export function newConversationUrl(service: SendService, handle: string, text: string): string {
  const literalHandle = encodeURIComponent(handle).replace(/%2B/g, '+').replace(/%40/g, '@');
  return `${URL_SCHEMES[service]}:${literalHandle}?body=${encodeURIComponent(text)}`;
}

/** The text and target go after "--" so a text starting with "-" is never read as an osascript option. */
export async function sendViaMessages(run: RunProcess, { method, target, service = 'iMessage', text }: SendTarget & { text: string }): Promise<SendResult> {
  if (method === 'ui') return sendInNewConversation(run, service, target, text);
  const script = method === 'chat' ? CHAT_SCRIPT : PARTICIPANT_SCRIPTS[service];
  const { failure } = await runChecked(run, OSASCRIPT, ['-e', script, '--', text, target]);
  return failure === undefined ? { ok: true } : { ok: false, error: failure.error };
}

/**
 * Nothing runs while the screen is locked. open shows the conversation by URL, then osascript presses Return only once
 * Messages is verified to show it (else ui_unverified); System Events refusing is accessibility_denied.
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

// Only reasons the owner can act on; any other failure has none.
function pressFailureReason({ errorNumber, noAssistiveAccess }: { errorNumber?: string; noAssistiveAccess: boolean }): SendFailureReason | undefined {
  if (noAssistiveAccess) return 'accessibility_denied';
  return errorNumber === UNVERIFIED_ERROR_NUMBER ? 'ui_unverified' : undefined;
}

// An unreadable answer counts as unlocked, so the send goes ahead: on a locked screen nothing is sent and no row confirms it.
async function screenLocked(run: RunProcess): Promise<boolean> {
  try {
    const { status, stdout } = await run(IOREG, IOREG_ARGS, '');
    return status === 0 && SCREEN_LOCKED.test(stdout);
  } catch {
    return false;
  }
}

// Privacy: a failure names only the exit status and, for osascript, the AppleScript error number, never argv or output.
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

/** The AppleScript error number ending osascript's stderr; the permissions check's Automation probe reads it too. */
export function appleScriptErrorNumber(stderr: string): string | undefined {
  return APPLESCRIPT_ERROR_NUMBER.exec(stderr.trim())?.[1];
}

// Only for osascript's stderr: another command's may echo its argv (open's URL).
function appleScriptError(stderr: string): { errorNumber?: string; noAssistiveAccess: boolean } {
  const errorNumber = appleScriptErrorNumber(stderr);
  const noAssistiveAccess = (errorNumber !== undefined && NO_ASSISTIVE_ACCESS_NUMBERS.has(errorNumber)) || stderr.includes(NO_ASSISTIVE_ACCESS_MESSAGE);
  return { errorNumber, noAssistiveAccess };
}

/** Polls chat.db for the owner's newest matching row since `since` until graceMs pass; rejects once the signal aborts. */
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
 * A one-shot look for crash recovery: the newest clean matching row, else the newest errored one, so a text sent
 * cleanly is never taken for a failed one.
 */
export async function findSentRow(chatDb: ChatDb, { to, textHash: hash, since }: { to: string; textHash: string; since: number }): Promise<SentMatch | undefined> {
  const recipient = normalizeRecipient(to);
  if (recipient.kind === 'invalid') return undefined;
  const where = recipient.kind === 'chat' ? { chatGuid: recipient.chatGuid } : { handle: recipient.handle };
  const matches = await matchingRows(chatDb.sentRowsSince(where, since - SENT_SKEW_MS), hash);
  return matches.find(({ error }) => error === 0) ?? matches[0];
}

/**
 * The earliest a later send may start so its confirmation cannot match a row an earlier one, ended at endedAt, could
 * have seen: its window opens SENT_SKEW_MS before its start.
 */
export function confirmWindowClearAt(endedAt: number): number {
  return endedAt + SENT_SKEW_MS + 1;
}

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

/** The owner-run script's arguments; --yes is the owner's go-ahead to send a real text, and anything off refuses with why. */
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

function sendOptions(args: readonly string[]): { to?: string; text?: string; method?: string; yes?: boolean } | undefined {
  const options = { to: { type: 'string' }, text: { type: 'string' }, method: { type: 'string' }, yes: { type: 'boolean' } } as const;
  try {
    return parseArgs({ args: args[0] === '--' ? args.slice(1) : [...args], options, strict: true }).values;
  } catch {
    return undefined;
  }
}

function forcedMethod(recipient: Recipient, method: string | undefined): { method?: SendMethod } | { why: string } {
  if (method === undefined) return {};
  if (!isSendMethod(method)) return { why: '--method is chat, participant or ui' };
  return recipient.kind === 'chat' && method !== 'chat' ? { why: `--method ${method} needs a handle for --to` } : { method };
}

function isSendMethod(value: string): value is SendMethod {
  return (SEND_METHODS as readonly string[]).includes(value);
}

function refusal(why: string): SendArgs {
  return { ok: false, error: `refusing: ${why}\n${SEND_USAGE}` };
}

// Hashes the body as the sync reads it (rowBody), so a send matches the row the sync would upload; keeps newest-first order.
async function matchingRows(rows: ChatDbRow[], hash: string): Promise<SentMatch[]> {
  const matches: SentMatch[] = [];
  for (const row of rows) {
    const text = rowBody(row);
    if (text !== null && (await textHash(text)) === hash) matches.push({ messageGuid: row.guid, error: row.error, service: serviceOf(row) });
  }
  return matches;
}

// The row's own service wins over its chat's.
function serviceOf({ service, chatService }: ChatDbRow): SentMatch['service'] {
  for (const named of [service, chatService]) if (named === 'SMS' || named === 'RCS') return named;
  return 'iMessage';
}
