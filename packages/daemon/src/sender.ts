// The app's sender (F012), split from app.ts: while linked, and only with message sync's chat.db, each open send request
// the link holds as queued is handled once, one at a time, oldest (createdAt) first: claimed on the bridge, its target
// resolved from chat.db, marked sending, sent through Messages and confirmed from chat.db (send-core.ts), and its attempt
// recorded: sent as the matched row's Messages ID, or failed (messages_error, send_error or no_match). A claim the bridge
// declines sends nothing. A bridge call that fails leaves the request where it is (a claimed or sending one is F015's
// lease recovery), and a stop during a send ends its wait for the confirmation, recording nothing. No retries (F013).
// Lines name only the requestId, status, method and result: never the recipient, text, chat GUID or handle.
import { join } from 'node:path';
import { Timestamp } from 'firebase/firestore';
import type { RecordAttemptInput } from '../../function/src/router.js';
import type { SendRequestFields } from './app-options.js';
import { ChatDb } from './chat-db.js';
import { runProcess, type RunProcess } from './keychain.js';
import type { BridgeCallOptions, OutboxChange } from './link.js';
import type { Logger } from './logger.js';
import { sendAndConfirm, resolveSendTarget, type SendAttempt } from './send-core.js';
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

export class Sender {
  // The requests this sender claimed, so none is started twice; one leaves once the link drops it.
  private readonly started = new Set<string>();
  // Each wake's pass, run one after another; and, while running, what a stop aborts.
  private passes: Promise<void> = Promise.resolve();
  private running: AbortController | undefined;

  constructor(private readonly options: SenderOptions) {}

  /** Starts sending the queued requests the link holds, and those that arrive later; nothing while it runs. */
  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    this.wake();
  }

  /** A change to the open send requests: a queued one is sent; one the link dropped is forgotten. */
  notice({ id, type, status }: OutboxChange): void {
    if (type === 'removed') this.started.delete(id);
    else if (status === 'queued') this.wake();
  }

  /** Stops sending, ending a confirmation's wait, and waits for the pass in progress to end. */
  async stop(): Promise<void> {
    this.running?.abort();
    this.running = undefined;
    await this.passes;
  }

  private wake(): void {
    const signal = this.running?.signal;
    if (signal !== undefined) this.passes = this.passes.then(() => this.pass(signal));
  }

  // Handles each queued request not yet tried in this pass, oldest first, until none is left or the sender stops.
  private async pass(signal: AbortSignal): Promise<void> {
    const tried = new Set<string>();
    for (let requestId = this.nextQueued(tried); requestId !== undefined && !signal.aborted; requestId = this.nextQueued(tried)) {
      tried.add(requestId);
      await this.send(requestId, signal).catch((error: unknown) => this.logFailure(requestId, error));
    }
  }

  // The oldest queued request (by createdAt) neither tried in this pass nor started by this sender.
  private nextQueued(tried: ReadonlySet<string>): string | undefined {
    let oldest: { requestId: string; createdAt: number } | undefined;
    for (const [requestId, fields] of this.options.openRequests()) {
      if (fields['status'] !== 'queued' || tried.has(requestId) || this.started.has(requestId)) continue;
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
        return;
      }
      this.started.add(requestId);
      const { method, target } = resolveSendTarget(chatDb, claimed.to);
      await call((options) => markSending(options, requestId));
      logger.info(`send started: requestId=${requestId} method=${method}`);
      const timings = { graceMs: confirmGraceMs, pollMs: confirmPollMs, signal };
      const attempt = await sendAndConfirm(chatDb, run, { method, target, text: claimed.text, textHash: claimed.textHash, ...timings });
      const { result, error, ...recorded } = recordedOf(attempt);
      const service = attempt.match?.service ?? 'iMessage';
      const { status } = await call((options) => recordAttempt(options, { requestId, attempt: { service, method, at: attempt.at, result, error }, ...recorded }));
      logger.info(`send attempt recorded: requestId=${requestId} method=${method} result=${result} status=${status}`);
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

// When the bridge created the request, epoch ms; one with no creation time yet comes last.
function createdAtMs(fields: SendRequestFields): number {
  const createdAt = fields['createdAt'];
  return createdAt instanceof Timestamp ? createdAt.toMillis() : Number.POSITIVE_INFINITY;
}

// osascript's failure is messages_error; no row within the grace, no_match; a row with a send error, send_error; else sent.
function recordedOf({ sent, match }: SendAttempt): Recorded {
  if (!sent.ok) return { result: 'error', error: sent.error, outcome: 'failed', reason: 'messages_error' };
  if (match === undefined) return { result: 'no_match', outcome: 'failed', reason: 'no_match' };
  if (match.error !== 0) return { result: 'error', error: `Messages error ${match.error}`, outcome: 'failed', reason: 'send_error' };
  return { result: 'sent', outcome: 'sent', sentMessageGuid: match.messageGuid };
}
