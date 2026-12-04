// The app's sender (F012), split from app.ts: while linked, and only with message sync's chat.db, each open send request
// the link holds as queued is handled once, one at a time, oldest (createdAt) first: claimed on the bridge, its target
// resolved from chat.db, marked sending, sent through Messages and confirmed from chat.db (send-core.ts), and its attempt
// recorded: sent as the matched row's Messages ID, or failed (messages_error, send_error or no_match). A claim the bridge
// declines sends nothing. A bridge call that fails leaves the request where it is (a claimed or sending one is F015's
// lease recovery), and a stop during a send ends its wait for the confirmation, recording nothing. F013: a request the
// bridge put in retry_wait after a failed attempt waits on its own timer until its nextAttemptAt, and until no row of its
// previous attempt can confirm it (a claim the bridge declines as not yet due waits a little more), so it never holds up
// the queued ones, and is then handled as a queued one is, through the service its claim names (SMS: its SMS chat, or
// else a participant of the SMS account). F014: a handle with no chat whose previous attempt (the claim's lastMethod)
// went as a participant is sent in a new conversation (ui), which fails as screen_locked or accessibility_denied when it
// cannot run. Lines name only the requestId, status, attempt, service, method, result and reason: never the recipient,
// text, chat GUID, handle or URL.
import { join } from 'node:path';
import { Timestamp } from 'firebase/firestore';
import type { RecordAttemptInput } from '../../function/src/router.js';
import type { SendRequestFields } from './app-options.js';
import { ChatDb } from './chat-db.js';
import { runProcess, type RunProcess } from './keychain.js';
import type { BridgeCallOptions, OutboxChange } from './link.js';
import type { Logger } from './logger.js';
import { confirmWindowClearAt, sendAndConfirm, resolveSendTarget, type SendAttempt } from './send-core.js';
import { claimSend, markSending, recordAttempt } from './trpc.js';

/** How the app sends (tests' seams): the osascript runner (the real one when omitted) and the confirmation's timings. */
export type SendOptions = { run?: RunProcess; confirmGraceMs?: number; confirmPollMs?: number };
export type SenderOptions = SendOptions & {
  /** The folder holding the Mac's chat.db (message sync's). */
  messagesDir: string;
  logger: Logger;
  /** Makes a call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
  /** The open send requests the link holds now, by requestId. */
  openRequests: () => ReadonlyMap<string, SendRequestFields>;
};
/** What an attempt made of the request, as outbox.recordAttempt takes it. */
type Recorded = Pick<RecordAttemptInput, 'outcome' | 'sentMessageGuid' | 'reason'> & Pick<RecordAttemptInput['attempt'], 'result' | 'error'>;

const CHAT_DB = 'chat.db';
// How much longer a retry waits when the bridge declines its claim as not yet due (the Mac's clock ahead of the bridge's).
const RETRY_RECHECK_MS = 1_000;
const RETRY_WAIT = 'retry_wait';

export class Sender {
  // The requests this sender claimed, so none is started twice; one leaves once the link drops it, or the bridge puts it
  // in retry_wait for its next attempt.
  private readonly started = new Set<string>();
  // Each retry_wait request's timer, due at its nextAttemptAt.
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // When this sender's last attempt at each request ended (its confirmation done), epoch ms.
  private readonly attemptEnds = new Map<string, number>();
  // Each wake's pass, run one after another; and, while running, what a stop aborts.
  private passes: Promise<void> = Promise.resolve();
  private running: AbortController | undefined;

  constructor(private readonly options: SenderOptions) {}

  /** Starts sending the queued requests the link holds, those waiting to retry once due, and those that arrive later; nothing while it runs. */
  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    for (const [requestId, fields] of this.options.openRequests()) if (fields['status'] === RETRY_WAIT) this.armRetry(requestId);
    this.wake();
  }

  /** A change to the open send requests: a queued one is sent; one waiting to retry, once due; one the link dropped is forgotten. */
  notice({ id, type, status }: OutboxChange): void {
    this.disarmRetry(id);
    if (type === 'removed') {
      this.started.delete(id);
      this.attemptEnds.delete(id);
    } else if (status === RETRY_WAIT) {
      this.started.delete(id);
      this.armRetry(id);
    } else if (status === 'queued') this.wake();
  }

  /** Stops sending, ending a confirmation's wait and every retry's timer, and waits for the pass in progress to end. */
  async stop(): Promise<void> {
    this.running?.abort();
    this.running = undefined;
    for (const requestId of [...this.retryTimers.keys()]) this.disarmRetry(requestId);
    await this.passes;
  }

  private wake(): void {
    const signal = this.running?.signal;
    if (signal !== undefined) this.passes = this.passes.then(() => this.pass(signal));
  }

  // Wakes the sender once the retry_wait request is due (dueAtMs, and not before notBefore), while it runs.
  private armRetry(requestId: string, notBefore = 0): void {
    const fields = this.options.openRequests().get(requestId);
    if (this.running === undefined || fields?.['status'] !== RETRY_WAIT) return;
    this.disarmRetry(requestId);
    const waitMs = Math.max(this.dueAtMs(requestId, fields), notBefore) - Date.now();
    this.retryTimers.set(requestId, setTimeout(() => this.retryDue(requestId), Math.max(waitMs, 0)));
  }

  // A retry's timer fired: the sender wakes once the request is due by this clock (a timer may fire a moment early).
  private retryDue(requestId: string): void {
    this.retryTimers.delete(requestId);
    const fields = this.options.openRequests().get(requestId);
    if (fields !== undefined && this.dueAtMs(requestId, fields) <= Date.now()) this.wake();
    else this.armRetry(requestId);
  }

  // When the request is due, epoch ms: a queued one now; a retry_wait one at its nextAttemptAt, but never before
  // confirmWindowClearAt the end of this sender's previous attempt at it, so the retry's confirmation can never match the
  // previous attempt's row (an errored row would record a sent retry as failed, and send it again), however short the
  // backoff; any other never.
  private dueAtMs(requestId: string, fields: SendRequestFields): number {
    if (fields['status'] === 'queued') return 0;
    if (fields['status'] !== RETRY_WAIT) return Number.POSITIVE_INFINITY;
    const ended = this.attemptEnds.get(requestId);
    return Math.max(nextAttemptAtMs(fields), ended === undefined ? 0 : confirmWindowClearAt(ended));
  }

  private disarmRetry(requestId: string): void {
    clearTimeout(this.retryTimers.get(requestId));
    this.retryTimers.delete(requestId);
  }

  // Handles each due request not yet tried in this pass, oldest first, until none is left or the sender stops.
  private async pass(signal: AbortSignal): Promise<void> {
    const tried = new Set<string>();
    for (let requestId = this.nextDue(tried); requestId !== undefined && !signal.aborted; requestId = this.nextDue(tried)) {
      tried.add(requestId);
      await this.send(requestId, signal).catch((error: unknown) => this.logFailure(requestId, error));
    }
  }

  // The oldest due request (by createdAt), queued or with its retry due, neither tried in this pass nor started by this
  // sender.
  private nextDue(tried: ReadonlySet<string>): string | undefined {
    let oldest: { requestId: string; createdAt: number } | undefined;
    for (const [requestId, fields] of this.options.openRequests()) {
      if (this.dueAtMs(requestId, fields) > Date.now() || tried.has(requestId) || this.started.has(requestId)) continue;
      const createdAt = createdAtMs(fields);
      if (oldest === undefined || createdAt < oldest.createdAt) oldest = { requestId, createdAt };
    }
    return oldest?.requestId;
  }

  // chat.db is opened first, so a Mac whose chat.db cannot be read claims nothing.
  private async send(requestId: string, signal: AbortSignal): Promise<void> {
    const { messagesDir, logger, call, run = runProcess, confirmGraceMs, confirmPollMs } = this.options;
    const chatDb = new ChatDb(join(messagesDir, CHAT_DB));
    try {
      const claimed = await call((options) => claimSend(options, requestId, signal));
      if (!claimed.claimed) {
        logger.info(`send not claimed: requestId=${requestId}`);
        this.armRetry(requestId, Date.now() + RETRY_RECHECK_MS);
        return;
      }
      this.started.add(requestId);
      const target = resolveSendTarget(chatDb, claimed.to, claimed.service, claimed.lastMethod);
      const { method } = target;
      await call((options) => markSending(options, requestId));
      const named = `requestId=${requestId} attempt=${claimed.attempt}`;
      logger.info(`send started: ${named} service=${claimed.service} method=${method}`);
      const timings = { graceMs: confirmGraceMs, pollMs: confirmPollMs, signal };
      const attempt = await sendAndConfirm(chatDb, run, { ...target, text: claimed.text, textHash: claimed.textHash, ...timings });
      this.attemptEnds.set(requestId, Date.now());
      const { result, error, ...recorded } = recordedOf(attempt);
      const service = attempt.match?.service ?? claimed.service;
      const { status } = await call((options) => recordAttempt(options, { requestId, attempt: { service, method, at: attempt.at, result, error }, ...recorded }));
      const reason = recorded.reason === undefined ? '' : ` reason=${recorded.reason}`;
      logger.info(`send attempt recorded: ${named} service=${service} method=${method} result=${result}${reason} status=${status}`);
    } finally {
      chatDb.close();
    }
  }

  // A failure names its class only: a node:sqlite or bridge error message can quote the request.
  private logFailure(requestId: string, error: unknown): void {
    const why = error instanceof Error ? error.name : 'error';
    this.options.logger.error(`send ${why === 'AbortError' ? 'interrupted' : `failed (${why})`}: requestId=${requestId}`);
  }
}

// When a retry_wait request is due, epoch ms; one with no nextAttemptAt is due now.
function nextAttemptAtMs(fields: SendRequestFields): number {
  const nextAttemptAt = fields['nextAttemptAt'];
  return nextAttemptAt instanceof Timestamp ? nextAttemptAt.toMillis() : 0;
}

// When the bridge created the request, epoch ms; one with no creation time yet comes last.
function createdAtMs(fields: SendRequestFields): number {
  const createdAt = fields['createdAt'];
  return createdAt instanceof Timestamp ? createdAt.toMillis() : Number.POSITIVE_INFINITY;
}

// osascript's failure is messages_error, unless a new conversation could not run (screen_locked, accessibility_denied);
// no row within the grace, no_match; a row with a send error, send_error; else sent.
function recordedOf({ sent, match }: SendAttempt): Recorded {
  if (!sent.ok) return { result: 'error', error: sent.error, outcome: 'failed', reason: sent.reason ?? 'messages_error' };
  if (match === undefined) return { result: 'no_match', outcome: 'failed', reason: 'no_match' };
  if (match.error !== 0) return { result: 'error', error: `Messages error ${match.error}`, outcome: 'failed', reason: 'send_error' };
  return { result: 'sent', outcome: 'sent', sentMessageGuid: match.messageGuid };
}
