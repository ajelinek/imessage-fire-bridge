// The app's sender: claims each due send request one at a time, oldest first, sends and confirms it, and records the
// attempt; requests left claimed or sending are recovered from chat.db once their lease ends, never resent through
// osascript. Privacy: lines name only ids, statuses and outcomes, never the recipient, text, chat GUID, handle or URL.
import { join } from 'node:path';
import { Timestamp } from 'firebase/firestore';
import type { Claimed } from '../../function/src/outbox-store.js';
import type { RecordAttemptInput, RecoverInput } from '../../function/src/router.js';
import type { SendRequestFields } from './app-options.js';
import { ChatDb } from './chat-db.js';
import { runProcess, type RunProcess } from './keychain.js';
import type { BridgeCallOptions, OutboxChange } from './link.js';
import { messagesFailureCause, type Logger } from './logger.js';
import { confirmWindowClearAt, findSentRow, sendAndConfirm, resolveSendTarget, type SendAttempt, type SendFailureReason, type SendMethod } from './send-core.js';
import { bridgeTrpc } from './trpc.js';

/** Tests' seams: the osascript runner (the real one when omitted) and the confirmation's timings. */
export type SendOptions = { run?: RunProcess; confirmGraceMs?: number; confirmPollMs?: number };
export type SenderOptions = SendOptions & {
  messagesDir: string;
  logger: Logger;
  /** Renews an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
  openRequests: () => ReadonlyMap<string, SendRequestFields>;
  paused: () => boolean;
  onPaused: () => void;
};
type ClaimedSend = Extract<Claimed, { claimed: true }>;
type Recorded = Pick<RecordAttemptInput, 'outcome' | 'sentMessageGuid' | 'reason'> & Pick<RecordAttemptInput['attempt'], 'result' | 'error'>;

const CHAT_DB = 'chat.db';
// Extra wait when the bridge declines a claim or recovery as not yet due (the Mac's clock ahead of the bridge's).
const RETRY_RECHECK_MS = 1_000;
// Retry delay for a failed or status_changed recovery: long enough not to hammer an outage, and always set so a quiet
// app never leaves the request stuck.
const RECOVERY_RECHECK_MS = 5_000;
// Well inside Node's timer limit (2^31-1 ms, past which a timer fires at once), and how late a send due while the Mac
// slept may go out.
const MAX_TIMER_WAIT_MS = 60_000;
const RETRY_WAIT = 'retry_wait';
const SCHEDULED = 'scheduled';
// Recovered once its lease ends unless this sender is sending it.
const LEASED: ReadonlySet<unknown> = new Set(['claimed', 'sending']);
const TIMED: ReadonlySet<unknown> = new Set([RETRY_WAIT, SCHEDULED, ...LEASED]);
// The ui failures found before Return could be pressed, so retried like any other failure.
const RETRIED_UI_FAILURES: ReadonlySet<SendFailureReason | undefined> = new Set(['screen_locked', 'accessibility_denied']);

export class Sender {
  // Claimed and being sent by this sender, so none is started twice.
  private readonly started = new Set<string>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  // When this sender's last attempt at (or recovery of) each request ended, epoch ms.
  private readonly attemptEnds = new Map<string, number>();
  // Requests this sender marked sending, by its own clock: recovered as sending even while the link still says claimed.
  private readonly sendingSince = new Map<string, number>();
  // Passes run one after another.
  private passes: Promise<void> = Promise.resolve();
  private running: AbortController | undefined;

  constructor(private readonly options: SenderOptions) {}

  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    this.resume();
  }

  /** After a send pause ends: every open request is armed again and the due ones are sent. */
  resume(): void {
    if (this.running === undefined) return;
    for (const requestId of this.options.openRequests().keys()) this.arm(requestId);
    this.wake();
  }

  notice({ id, type, status }: OutboxChange): void {
    this.disarm(id);
    if (type === 'removed' || !LEASED.has(status)) this.sendingSince.delete(id);
    if (type === 'removed') {
      this.started.delete(id);
      this.attemptEnds.delete(id);
    } else if (status === RETRY_WAIT) {
      this.started.delete(id);
      this.arm(id);
    } else if (status === 'queued') this.wake();
    else this.arm(id);
  }

  async stop(): Promise<void> {
    this.running?.abort();
    this.running = undefined;
    for (const requestId of [...this.timers.keys()]) this.disarm(requestId);
    await this.passes;
  }

  private wake(): void {
    const signal = this.running?.signal;
    if (signal !== undefined) this.passes = this.passes.then(() => this.pass(signal));
  }

  // A request never due (one this sender is sending) gets no timer.
  private arm(requestId: string, notBefore = 0): void {
    const fields = this.options.openRequests().get(requestId);
    if (this.running === undefined || fields === undefined || !TIMED.has(fields['status'])) return;
    this.disarm(requestId);
    const dueAt = this.dueAtMs(requestId, fields);
    if (dueAt === Number.POSITIVE_INFINITY) return;
    const waitMs = Math.max(dueAt, notBefore) - Date.now();
    this.timers.set(requestId, setTimeout(() => this.timerDue(requestId), Math.min(Math.max(waitMs, 0), MAX_TIMER_WAIT_MS)));
  }

  // Rechecks the due time: a timer may fire a moment early, or be capped by MAX_TIMER_WAIT_MS.
  private timerDue(requestId: string): void {
    this.timers.delete(requestId);
    const fields = this.options.openRequests().get(requestId);
    if (fields !== undefined && this.dueAtMs(requestId, fields) <= Date.now()) this.wake();
    else this.arm(requestId);
  }

  // Epoch ms; while sends are paused only a leased request is ever due, since recovery never sends.
  private dueAtMs(requestId: string, fields: SendRequestFields): number {
    const status = fields['status'];
    if (!LEASED.has(status) && this.options.paused()) return Number.POSITIVE_INFINITY;
    if (status === 'queued') return 0;
    if (status === SCHEDULED) return timeMs(fields['sendAt']) ?? Number.POSITIVE_INFINITY;
    if (LEASED.has(status)) return this.started.has(requestId) ? Number.POSITIVE_INFINITY : leaseEndMs(fields, this.sendingSince.get(requestId));
    return status === RETRY_WAIT ? this.retryDueAtMs(requestId, fields) : Number.POSITIVE_INFINITY;
  }

  // Never before the previous attempt's confirm window clears: an errored row it saw would record a sent retry as failed
  // and send it again, however short the backoff.
  private retryDueAtMs(requestId: string, fields: SendRequestFields): number {
    const ended = this.attemptEnds.get(requestId);
    return Math.max(timeMs(fields['nextAttemptAt']) ?? 0, ended === undefined ? 0 : confirmWindowClearAt(ended));
  }

  private disarm(requestId: string): void {
    clearTimeout(this.timers.get(requestId));
    this.timers.delete(requestId);
  }

  private async pass(signal: AbortSignal): Promise<void> {
    const tried = new Set<string>();
    for (let requestId = this.nextDue(tried); requestId !== undefined && !signal.aborted; requestId = this.nextDue(tried)) {
      tried.add(requestId);
      await this.handle(requestId, signal).catch((error: unknown) => this.logFailure(requestId, error));
    }
  }

  private nextDue(tried: ReadonlySet<string>): string | undefined {
    let oldest: { requestId: string; createdAt: number } | undefined;
    for (const [requestId, fields] of this.options.openRequests()) {
      if (this.dueAtMs(requestId, fields) > Date.now() || tried.has(requestId) || this.started.has(requestId)) continue;
      const createdAt = timeMs(fields['createdAt']) ?? Number.POSITIVE_INFINITY;
      if (oldest === undefined || createdAt < oldest.createdAt) oldest = { requestId, createdAt };
    }
    return oldest?.requestId;
  }

  // chat.db is opened before a claim, so a Mac whose chat.db cannot be read claims nothing.
  private async handle(requestId: string, signal: AbortSignal): Promise<void> {
    const fields = this.options.openRequests().get(requestId);
    if (fields !== undefined && LEASED.has(fields['status'])) await this.recover(requestId, fields);
    else await this.withChatDb((chatDb) => this.send(chatDb, requestId, signal));
  }

  private async withChatDb<T>(use: (chatDb: ChatDb) => Promise<T>): Promise<T> {
    const chatDb = new ChatDb(join(this.options.messagesDir, CHAT_DB));
    try {
      return await use(chatDb);
    } finally {
      chatDb.close();
    }
  }

  private async send(chatDb: ChatDb, requestId: string, signal: AbortSignal): Promise<void> {
    const { call } = this.options;
    const claimed = await call((options) => bridgeTrpc(options).outbox.claim.mutate({ requestId }, { signal }));
    if (!claimed.claimed) {
      this.declined(requestId, claimed.paused === true);
      return;
    }
    this.started.add(requestId);
    this.sendingSince.delete(requestId);
    try {
      await this.attempt(chatDb, requestId, claimed, signal);
    } catch (error) {
      // Outcome never recorded: left to lease recovery, which reads chat.db first if it was marked sending here.
      this.started.delete(requestId);
      this.arm(requestId);
      throw error;
    }
  }

  // Declined as paused: the request waits for resume. Otherwise it was not yet due and is tried again a little later.
  private declined(requestId: string, paused: boolean): void {
    if (paused) {
      this.options.logger.info(`send not claimed (paused): requestId=${requestId}`);
      this.options.onPaused();
      return;
    }
    this.options.logger.info(`send not claimed: requestId=${requestId}`);
    this.arm(requestId, Date.now() + RETRY_RECHECK_MS);
  }

  private async attempt(chatDb: ChatDb, requestId: string, claimed: ClaimedSend, signal: AbortSignal): Promise<void> {
    const { logger, call, run = runProcess, confirmGraceMs, confirmPollMs } = this.options;
    const target = resolveSendTarget(chatDb, claimed.to, claimed.service, claimed.lastMethod);
    const { method } = target;
    const startedAt = Date.now();
    await call((options) => bridgeTrpc(options).outbox.markSending.mutate({ requestId, method, startedAt }));
    this.sendingSince.set(requestId, startedAt);
    const named = `requestId=${requestId} attempt=${claimed.attempt}`;
    logger.info(`send started: ${named} service=${claimed.service} method=${method}`);
    const timings = { graceMs: confirmGraceMs, pollMs: confirmPollMs, signal };
    const attempt = await sendAndConfirm(chatDb, run, { ...target, text: claimed.text, textHash: claimed.textHash, ...timings });
    this.attemptEnds.set(requestId, Date.now());
    const { result, error, ...recorded } = recordedOf(attempt, method);
    const service = attempt.match?.service ?? claimed.service;
    const { status } = await call((options) => bridgeTrpc(options).outbox.recordAttempt.mutate({ requestId, attempt: { service, method, at: attempt.at, result, error }, ...recorded }));
    this.sendingSince.delete(requestId);
    const reason = recorded.reason === undefined ? '' : ` reason=${recorded.reason}`;
    logger.info(`send attempt recorded: ${named} service=${service} method=${method} result=${result}${reason} status=${status}`);
  }

  // Never sends.
  private async recover(requestId: string, fields: SendRequestFields): Promise<void> {
    try {
      await this.tryRecover(requestId, fields);
    } catch (error) {
      this.arm(requestId, Date.now() + RECOVERY_RECHECK_MS);
      throw error;
    }
  }

  // Recovers as sending when this sender marked it so, whatever the link holds. A decline other than not yet due ends
  // this sender's own view of it.
  private async tryRecover(requestId: string, fields: SendRequestFields): Promise<void> {
    const { logger, call } = this.options;
    const ownStart = this.sendingSince.get(requestId);
    const status = ownStart !== undefined || fields['status'] === 'sending' ? 'sending' : 'claimed';
    const found = status === 'sending' ? await this.foundRow(fields, ownStart) : null;
    this.attemptEnds.set(requestId, Date.now());
    const recovered = await call((options) => bridgeTrpc(options).outbox.recover.mutate({ requestId, status, found }));
    if (recovered.recovered || recovered.reason !== 'not_expired') this.sendingSince.delete(requestId);
    if (recovered.recovered) {
      logger.info(`send recovered: requestId=${requestId} status=${recovered.status}`);
      return;
    }
    logger.info(`send not recovered: requestId=${requestId} reason=${recovered.reason}`);
    if (recovered.reason === 'not_expired') this.arm(requestId, Date.now() + RETRY_RECHECK_MS);
    else if (recovered.reason === 'status_changed') this.arm(requestId, Date.now() + RECOVERY_RECHECK_MS);
  }

  // Only for sending requests: a claimed one was never sent, since sending is marked before Messages is asked.
  private async foundRow(fields: SendRequestFields, ownStart: number | undefined): Promise<RecoverInput['found']> {
    const startedAt = ownStart ?? timeMs(fields['sendingStartedAt']) ?? leaseStartMs(fields) ?? Date.now();
    const where = { to: String(fields['to']), textHash: String(fields['textHash']), since: startedAt };
    const row = await this.withChatDb((chatDb) => findSentRow(chatDb, where));
    if (row === undefined) return null;
    return { sentMessageGuid: row.messageGuid, service: row.service, at: startedAt, error: row.error !== 0 };
  }

  // A failure names its cause only: a node:sqlite or bridge error message can quote the request.
  private logFailure(requestId: string, error: unknown): void {
    const interrupted = error instanceof Error && error.name === 'AbortError';
    this.options.logger.error(`send ${interrupted ? 'interrupted' : `failed (${messagesFailureCause(error)})`}: requestId=${requestId}`);
  }
}

function timeMs(value: unknown): number | undefined {
  return value instanceof Timestamp ? value.toMillis() : undefined;
}

function leaseStartMs(fields: SendRequestFields): number | undefined {
  return (fields['status'] === 'sending' ? timeMs(fields['sendingAt']) : undefined) ?? timeMs(fields['claimedAt']);
}

// This sender's own start wins over the link's view.
function leaseEndMs(fields: SendRequestFields, ownStart: number | undefined): number {
  const startMs = ownStart ?? leaseStartMs(fields);
  const leaseSeconds = fields['claimLeaseSeconds'];
  if (startMs === undefined || typeof leaseSeconds !== 'number') return Number.POSITIVE_INFINITY;
  return startMs + leaseSeconds * 1_000;
}

// no_match and every ui failure but RETRIED_UI_FAILURES are unconfirmed, never retried: the text may have gone out (Return
// may have been pressed before osascript failed), or the owner may still send the conversation left open.
function recordedOf({ sent, match }: SendAttempt, method: SendMethod): Recorded {
  if (!sent.ok) {
    const unconfirmed = method === 'ui' && !RETRIED_UI_FAILURES.has(sent.reason);
    return { result: 'error', error: sent.error, outcome: unconfirmed ? 'unconfirmed' : 'failed', reason: sent.reason ?? 'messages_error' };
  }
  if (match === undefined) return { result: 'no_match', outcome: 'unconfirmed', reason: 'no_match' };
  if (match.error !== 0) return { result: 'error', error: `Messages error ${match.error}`, outcome: 'failed', reason: 'send_error' };
  return { result: 'sent', outcome: 'sent', sentMessageGuid: match.messageGuid };
}
