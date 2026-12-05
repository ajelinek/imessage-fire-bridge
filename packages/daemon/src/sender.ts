// The app's sender (F012), split from app.ts: while linked, and only with message sync's chat.db, each open send request
// the link holds as queued is handled once, one at a time, oldest (createdAt) first: claimed on the bridge, its target
// resolved from chat.db, marked sending, sent through Messages and confirmed from chat.db (send-core.ts), and its attempt
// recorded: sent as the matched row's Messages ID, or failed (messages_error, send_error or no_match). A claim the bridge
// declines sends nothing. A bridge call that fails leaves the request where it is, and a stop during a send ends its wait
// for the confirmation, recording nothing; either way the request is left to lease recovery (F015). F013: a request the
// bridge put in retry_wait after a failed attempt waits on its own timer until its nextAttemptAt, and until no row of its
// previous attempt can confirm it (a claim the bridge declines as not yet due waits a little more), so it never holds up
// the queued ones, and is then handled as a queued one is, through the service its claim names (SMS: its SMS chat, or
// else a participant of the SMS account). F014: a handle with no chat whose previous attempt (the claim's lastMethod)
// went as a participant is sent in a new conversation (ui), which fails as screen_locked or accessibility_denied when it
// cannot run. F015: a claimed or sending request this sender is not sending (left by a stopped app, or by a send of its
// own whose outcome was never recorded) waits on its own timer until its lease ends (claimLeaseSeconds from its claimedAt,
// or sendingAt), then is recovered, never through osascript: a claimed one was never sent (sending is marked before
// Messages is asked), so the bridge puts it back in the queue; for a sending one chat.db is read once for its row, sent
// since this Mac began sending it by its own clock, and the bridge told what was found and for which status. A request
// this sender marked sending itself is recovered as sending even while the link still holds it as claimed (its listener
// lagging), so it is always looked for in chat.db. A recovery the bridge declines as not yet due waits a little more, and
// one it declines because the request's status is not the one the finding was made for (the link's view out of date),
// or one that fails (the bridge down, chat.db unreadable), longer, and is then made again from the link's fresh view; one
// the bridge puts back in the queue or in retry_wait is then sent as any other. F016: a scheduled request waits on its own
// timer until its sendAt (the bridge decides by its own clock, so a claim it declines as not yet due waits a little more),
// then is sent as a queued one; one whose sendAt passed while the app was not running is due at once. No timer waits
// longer than MAX_TIMER_WAIT_MS: one not yet due then is armed again, so a far sendAt never overflows Node's timer, and a
// timer that slept with the Mac fires within that long of its waking. F019: while every send is paused (as the app's send
// pause holds it) no queued, scheduled or retry_wait request is due, so none is claimed and none has a timer; a claimed or
// sending one is still recovered once its lease ends (recovery never sends). A claim the bridge declines as paused tells
// the app so and waits for resume, which arms every open request again and wakes the sender. Lines name only the
// requestId, status, attempt, service, method, result and reason: never the recipient, text, chat GUID, handle or URL.
import { join } from 'node:path';
import { Timestamp } from 'firebase/firestore';
import { DEFAULT_CLAIM_LEASE_SECONDS } from '../../function/src/api-contract.js';
import type { Claimed } from '../../function/src/outbox-store.js';
import type { RecordAttemptInput, RecoverInput } from '../../function/src/router.js';
import type { SendRequestFields } from './app-options.js';
import { ChatDb } from './chat-db.js';
import { runProcess, type RunProcess } from './keychain.js';
import type { BridgeCallOptions, OutboxChange } from './link.js';
import type { Logger } from './logger.js';
import { confirmWindowClearAt, findSentRow, sendAndConfirm, resolveSendTarget, type SendAttempt } from './send-core.js';
import { claimSend, markSending, recordAttempt, recoverSend } from './trpc.js';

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
  /** Whether every send is paused now (F019), and what to do when a claim is declined as paused. */
  paused: () => boolean;
  onPaused: () => void;
};
/** A request this sender claimed: what outbox.claim answered. */
type ClaimedSend = Extract<Claimed, { claimed: true }>;
/** What an attempt made of the request, as outbox.recordAttempt takes it. */
type Recorded = Pick<RecordAttemptInput, 'outcome' | 'sentMessageGuid' | 'reason'> & Pick<RecordAttemptInput['attempt'], 'result' | 'error'>;

const CHAT_DB = 'chat.db';
// How much longer a retry (or a recovery, F015) waits when the bridge declines its claim (or recovery) as not yet due
// (the Mac's clock ahead of the bridge's).
const RETRY_RECHECK_MS = 1_000;
// How long a recovery that failed (the bridge down, chat.db unreadable), or that the bridge declined as made for another
// status than the request's (the link's view lagging), waits before it is tried again (F015): longer than a not-yet-due
// recheck, so an outage is not hammered, and set at all, so a quiet app never leaves the request stuck.
const RECOVERY_RECHECK_MS = 5_000;
// How far before its claim a sending request marked before F015 (with no start time by this Mac's clock) is looked for
// in chat.db: its claimedAt is the bridge's time, so the window allows for that much clock skew between the two. It may
// reach an earlier send's row, which the bridge refuses when another request was sent as it.
const LEGACY_SKEW_ALLOWANCE_MS = 5 * 60_000;
// The longest a timer waits before it checks again whether its request is due (F016): well inside Node's limit (2^31-1
// ms, about 24.8 days, past which a timer fires at once), and how late a send due while the Mac slept may go out.
const MAX_TIMER_WAIT_MS = 60_000;
const RETRY_WAIT = 'retry_wait';
const SCHEDULED = 'scheduled';
// The statuses of a request some app claimed, recovered once its lease ends unless this sender is sending it (F015).
const LEASED: ReadonlySet<unknown> = new Set(['claimed', 'sending']);
// The statuses that wait on a timer: a retry until its nextAttemptAt, a leased request until its lease ends, and (F016) a
// scheduled one until its sendAt.
const TIMED: ReadonlySet<unknown> = new Set([RETRY_WAIT, SCHEDULED, ...LEASED]);

export class Sender {
  // The requests this sender claimed and is sending, so none is started twice; one leaves once the link drops it, the
  // bridge puts it in retry_wait for its next attempt, or its send ends without its outcome recorded (F015).
  private readonly started = new Set<string>();
  // Each timed request's timer, due at its nextAttemptAt (retry_wait) or its lease's end (claimed, sending).
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  // When this sender's last attempt at (or recovery of) each request ended (its look in chat.db done), epoch ms.
  private readonly attemptEnds = new Map<string, number>();
  // When this sender began sending each request it marked sending whose outcome is not yet known, by its own clock (F015):
  // the link may still hold it as claimed, but it is recovered as sending, looked for in chat.db since then.
  private readonly sendingSince = new Map<string, number>();
  // Each wake's pass, run one after another; and, while running, what a stop aborts.
  private passes: Promise<void> = Promise.resolve();
  private running: AbortController | undefined;

  constructor(private readonly options: SenderOptions) {}

  /**
   * Starts sending the queued requests the link holds, those waiting to retry once due, those left claimed or sending
   * once their lease ends, and those that arrive later; nothing while it runs.
   */
  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    this.resume();
  }

  /** Sending resumed (F019): every open request is armed again, and the due ones are sent; nothing while not running. */
  resume(): void {
    if (this.running === undefined) return;
    for (const requestId of this.options.openRequests().keys()) this.arm(requestId);
    this.wake();
  }

  /**
   * A change to the open send requests: a queued one is sent; one waiting to retry, once due; one claimed or sending,
   * once its lease ends unless this sender is sending it; one the link dropped is forgotten.
   */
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

  /** Stops sending, ending a confirmation's wait and every timer, and waits for the pass in progress to end. */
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

  // Wakes the sender once the timed request is due (dueAtMs, and not before notBefore), while it runs; a request never
  // due (one this sender is sending) gets no timer.
  private arm(requestId: string, notBefore = 0): void {
    const fields = this.options.openRequests().get(requestId);
    if (this.running === undefined || fields === undefined || !TIMED.has(fields['status'])) return;
    this.disarm(requestId);
    const dueAt = this.dueAtMs(requestId, fields);
    if (dueAt === Number.POSITIVE_INFINITY) return;
    const waitMs = Math.max(dueAt, notBefore) - Date.now();
    this.timers.set(requestId, setTimeout(() => this.timerDue(requestId), Math.min(Math.max(waitMs, 0), MAX_TIMER_WAIT_MS)));
  }

  // A request's timer fired: the sender wakes once the request is due by this clock (a timer may fire a moment early).
  private timerDue(requestId: string): void {
    this.timers.delete(requestId);
    const fields = this.options.openRequests().get(requestId);
    if (fields !== undefined && this.dueAtMs(requestId, fields) <= Date.now()) this.wake();
    else this.arm(requestId);
  }

  // When the request is due, epoch ms: a queued one now; a retry_wait one at its nextAttemptAt, but never before
  // confirmWindowClearAt the end of this sender's previous attempt at (or recovery of) it, so the retry's confirmation can
  // never match a row that attempt could have seen (an errored row would record a sent retry as failed, and send it
  // again), however short the backoff; a claimed or sending one this sender is not sending once its lease ends (F015);
  // a scheduled one at its sendAt (F016); any other never; and (F019) while paused, none but a leased one.
  private dueAtMs(requestId: string, fields: SendRequestFields): number {
    const status = fields['status'];
    if (!LEASED.has(status) && this.options.paused()) return Number.POSITIVE_INFINITY;
    if (status === 'queued') return 0;
    if (status === SCHEDULED) return timeMs(fields['sendAt']) ?? Number.POSITIVE_INFINITY;
    if (LEASED.has(status)) return this.started.has(requestId) ? Number.POSITIVE_INFINITY : leaseEndMs(fields, this.sendingSince.get(requestId));
    return status === RETRY_WAIT ? this.retryDueAtMs(requestId, fields) : Number.POSITIVE_INFINITY;
  }

  // When a retry_wait request is due: its nextAttemptAt, but never before confirmWindowClearAt the end of this sender's
  // previous attempt at (or recovery of) it.
  private retryDueAtMs(requestId: string, fields: SendRequestFields): number {
    const ended = this.attemptEnds.get(requestId);
    return Math.max(timeMs(fields['nextAttemptAt']) ?? 0, ended === undefined ? 0 : confirmWindowClearAt(ended));
  }

  private disarm(requestId: string): void {
    clearTimeout(this.timers.get(requestId));
    this.timers.delete(requestId);
  }

  // Handles each due request not yet tried in this pass, oldest first, until none is left or the sender stops.
  private async pass(signal: AbortSignal): Promise<void> {
    const tried = new Set<string>();
    for (let requestId = this.nextDue(tried); requestId !== undefined && !signal.aborted; requestId = this.nextDue(tried)) {
      tried.add(requestId);
      await this.handle(requestId, signal).catch((error: unknown) => this.logFailure(requestId, error));
    }
  }

  // The oldest due request (by createdAt), queued, with its retry due or its lease ended, neither tried in this pass nor
  // started by this sender.
  private nextDue(tried: ReadonlySet<string>): string | undefined {
    let oldest: { requestId: string; createdAt: number } | undefined;
    for (const [requestId, fields] of this.options.openRequests()) {
      if (this.dueAtMs(requestId, fields) > Date.now() || tried.has(requestId) || this.started.has(requestId)) continue;
      const createdAt = timeMs(fields['createdAt']) ?? Number.POSITIVE_INFINITY;
      if (oldest === undefined || createdAt < oldest.createdAt) oldest = { requestId, createdAt };
    }
    return oldest?.requestId;
  }

  // A due request is recovered when some app claimed it (F015), else sent. chat.db is opened before a claim, so a Mac
  // whose chat.db cannot be read claims nothing.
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
    const { logger, call } = this.options;
    const claimed = await call((options) => claimSend(options, requestId, signal));
    if (!claimed.claimed) {
      this.declined(requestId, claimed.paused === true);
      return;
    }
    this.started.add(requestId);
    this.sendingSince.delete(requestId);
    try {
      await this.attempt(chatDb, requestId, claimed, signal);
    } catch (error) {
      // Its outcome was never recorded: the request is left to lease recovery, as sending (chat.db read first) once it was
      // marked so here, whatever the link holds.
      this.started.delete(requestId);
      this.arm(requestId);
      throw error;
    }
  }

  // A claim the bridge declined: as paused (F019), the app is told and the request waits for resume; else as not yet due,
  // it is tried again a little later.
  private declined(requestId: string, paused: boolean): void {
    if (paused) {
      this.options.logger.info(`send not claimed (paused): requestId=${requestId}`);
      this.options.onPaused();
      return;
    }
    this.options.logger.info(`send not claimed: requestId=${requestId}`);
    this.arm(requestId, Date.now() + RETRY_RECHECK_MS);
  }

  // Sends the claimed request, confirms it from chat.db, and records the attempt.
  private async attempt(chatDb: ChatDb, requestId: string, claimed: ClaimedSend, signal: AbortSignal): Promise<void> {
    const { logger, call, run = runProcess, confirmGraceMs, confirmPollMs } = this.options;
    const target = resolveSendTarget(chatDb, claimed.to, claimed.service, claimed.lastMethod);
    const { method } = target;
    const startedAt = Date.now();
    await call((options) => markSending(options, { requestId, method, startedAt }));
    this.sendingSince.set(requestId, startedAt);
    const named = `requestId=${requestId} attempt=${claimed.attempt}`;
    logger.info(`send started: ${named} service=${claimed.service} method=${method}`);
    const timings = { graceMs: confirmGraceMs, pollMs: confirmPollMs, signal };
    const attempt = await sendAndConfirm(chatDb, run, { ...target, text: claimed.text, textHash: claimed.textHash, ...timings });
    this.attemptEnds.set(requestId, Date.now());
    const { result, error, ...recorded } = recordedOf(attempt);
    const service = attempt.match?.service ?? claimed.service;
    const { status } = await call((options) => recordAttempt(options, { requestId, attempt: { service, method, at: attempt.at, result, error }, ...recorded }));
    this.sendingSince.delete(requestId);
    const reason = recorded.reason === undefined ? '' : ` reason=${recorded.reason}`;
    logger.info(`send attempt recorded: ${named} service=${service} method=${method} result=${result}${reason} status=${status}`);
  }

  // Recovers a claimed or sending request whose lease has ended (F015), and when that fails tries again after
  // RECOVERY_RECHECK_MS. Never sends.
  private async recover(requestId: string, fields: SendRequestFields): Promise<void> {
    try {
      await this.tryRecover(requestId, fields);
    } catch (error) {
      this.arm(requestId, Date.now() + RECOVERY_RECHECK_MS);
      throw error;
    }
  }

  // Tells the bridge what chat.db holds for the request (foundRow) and the status that was found for: sending when this
  // sender marked it so, else the link's. A decline other than not yet due ends this sender's own view of it.
  private async tryRecover(requestId: string, fields: SendRequestFields): Promise<void> {
    const { logger, call } = this.options;
    const ownStart = this.sendingSince.get(requestId);
    const status = ownStart !== undefined || fields['status'] === 'sending' ? 'sending' : 'claimed';
    const found = status === 'sending' ? await this.foundRow(fields, ownStart) : null;
    this.attemptEnds.set(requestId, Date.now());
    const recovered = await call((options) => recoverSend(options, { requestId, status, found }));
    if (recovered.recovered || recovered.reason !== 'not_expired') this.sendingSince.delete(requestId);
    if (recovered.recovered) {
      logger.info(`send recovered: requestId=${requestId} status=${recovered.status}`);
      return;
    }
    logger.info(`send not recovered: requestId=${requestId} reason=${recovered.reason}`);
    if (recovered.reason === 'not_expired') this.arm(requestId, Date.now() + RETRY_RECHECK_MS);
    else if (recovered.reason === 'status_changed') this.arm(requestId, Date.now() + RECOVERY_RECHECK_MS);
  }

  // What chat.db holds for a sending request (a claimed one was never sent, so is never looked for): its row (a clean one
  // first) sent since this Mac began sending it (by this sender's own start, else the link's sendingStartedAt, else
  // legacySinceMs's legacy allowance), as an attempt begun then.
  private async foundRow(fields: SendRequestFields, ownStart: number | undefined): Promise<RecoverInput['found']> {
    const startedAt = ownStart ?? timeMs(fields['sendingStartedAt']);
    const where = { to: String(fields['to']), textHash: String(fields['textHash']), since: startedAt ?? legacySinceMs(fields) };
    const row = await this.withChatDb((chatDb) => findSentRow(chatDb, where));
    if (row === undefined) return null;
    const at = startedAt ?? leaseStartMs(fields) ?? Date.now();
    return { sentMessageGuid: row.messageGuid, service: row.service, at, error: row.error !== 0 };
  }

  // A failure names its class only: a node:sqlite or bridge error message can quote the request.
  private logFailure(requestId: string, error: unknown): void {
    const why = error instanceof Error ? error.name : 'error';
    this.options.logger.error(`send ${why === 'AbortError' ? 'interrupted' : `failed (${why})`}: requestId=${requestId}`);
  }
}

// A stored time as epoch ms; undefined when it is not set.
function timeMs(value: unknown): number | undefined {
  return value instanceof Timestamp ? value.toMillis() : undefined;
}

// When a claimed or sending request's lease started (F015), epoch ms: its sendingAt when sending, else its claimedAt;
// undefined with neither.
function leaseStartMs(fields: SendRequestFields): number | undefined {
  return (fields['status'] === 'sending' ? timeMs(fields['sendingAt']) : undefined) ?? timeMs(fields['claimedAt']);
}

// From when a sending request with no start time by this Mac's clock (marked before F015) is looked for in chat.db
// (F015), epoch ms by this Mac's clock, as chat.db's dates are: LEGACY_SKEW_ALLOWANCE_MS before its claimedAt.
function legacySinceMs(fields: SendRequestFields): number {
  return (timeMs(fields['claimedAt']) ?? 0) - LEGACY_SKEW_ALLOWANCE_MS;
}

// When its lease ends, epoch ms: claimLeaseSeconds (the default for a request from before F015) after it started (when
// this sender began sending it, if it did, else as the link holds it); never without a start, as the bridge sees it.
function leaseEndMs(fields: SendRequestFields, ownStart: number | undefined): number {
  const startMs = ownStart ?? leaseStartMs(fields);
  const leaseSeconds = fields['claimLeaseSeconds'];
  if (startMs === undefined) return Number.POSITIVE_INFINITY;
  return startMs + (typeof leaseSeconds === 'number' ? leaseSeconds : DEFAULT_CLAIM_LEASE_SECONDS) * 1_000;
}

// osascript's failure is messages_error, unless a new conversation could not run (screen_locked, accessibility_denied);
// no row within the grace, no_match; a row with a send error, send_error; else sent.
function recordedOf({ sent, match }: SendAttempt): Recorded {
  if (!sent.ok) return { result: 'error', error: sent.error, outcome: 'failed', reason: sent.reason ?? 'messages_error' };
  if (match === undefined) return { result: 'no_match', outcome: 'failed', reason: 'no_match' };
  if (match.error !== 0) return { result: 'error', error: `Messages error ${match.error}`, outcome: 'failed', reason: 'send_error' };
  return { result: 'sent', outcome: 'sent', sentMessageGuid: match.messageGuid };
}
