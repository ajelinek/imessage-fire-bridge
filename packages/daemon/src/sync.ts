// Live message sync (no Electron): while Linked, new chat.db rows and changes go to the bridge's cloud copy, one pass at
// a time. The watermark advances and is saved only once the bridge confirms a call. Logs carry counts, ROWIDs, durations
// and error classes only: never text, handles, names, GUIDs or emoji.
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import { CaptionQueue } from './caption-queue.js';
import { CAPTIONING_OFF, type CaptioningChoice } from './captioning-setting.js';
import { ChatDb, type ChangePosition, type ChatDbAttachment, type ChatDbRow } from './chat-db.js';
import { ContactsBook } from './contacts.js';
import { HistoryState, type CloudCopyView } from './history-state.js';
import { ApiVersionMismatchError, isRefusal } from './link.js';
import { failureLine, type Logger } from './logger.js';
import { ChangeScan, type ChangeCall } from './sync-changes.js';
import { SYNC_ERROR_AFTER_MS, SyncHealth, type SyncHealthView } from './sync-health.js';
import { addCounts, countsLine, pushedLine, rowsOf, trimmedCounts, unsentCounts, wipedLine, withheldCounts, type RowRange, type SyncCounts } from './sync-log.js';
import { captionedAttachments, isLinked, isTapback, pushInput, reactionRow, sentRow, type ReactionRow, type SentRow } from './sync-payload.js';

/** The system's sleep and wake notices, as Electron's powerMonitor gives them. */
export type PowerEvents = {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener(event: 'suspend' | 'resume', listener: () => void): unknown;
};
/** The timings and search path are for tests; with no `power`, sync never holds for sleep. */
export type MessageSyncPaths = {
  messagesDir: string;
  contactsDir: string;
  userDataDir: string;
  pollMs?: number;
  callTimeoutMs?: number;
  syncErrorAfterMs?: number;
  chatLinkWaitMs?: number;
  captionWaitMs?: number;
  captionerSearchPath?: readonly string[];
  power?: PowerEvents;
};
export type MessageSyncOptions = MessageSyncPaths & {
  /** The bridge the watermark belongs to. */
  bridgeUrl: URL;
  logger: Logger;
  /** sync.pushMessages; resolves once the bridge has stored the call. */
  push: (input: PushMessagesInput, signal: AbortSignal) => Promise<PushMessagesResult>;
  /** sync.wipe; resolves once the bridge has deleted the call's documents. */
  wipe: (signal: AbortSignal) => Promise<WipeResult>;
  onCloudCopy?: (view: CloudCopyView) => void;
  /** Captioning is off when omitted. */
  captioning?: () => CaptioningChoice;
  onHealth?: () => void;
};
/** One chunk of rows read; its counts join the pass's only once its call is confirmed. */
type Chunk = RowRange & { more: boolean; input: PushMessagesInput | undefined; sentMessages: SentRow[]; counts: SyncCounts };
/** timedOut: abandoned at the sync call timeout; slept: a reset's wipe cut short by sleep, resumed on waking. */
type Outcome = 'confirmed' | 'failed' | 'timedOut' | 'slept';
type Called<T> = { outcome: 'confirmed'; answer: T } | { outcome: Exclude<Outcome, 'confirmed'> };

const CHAT_DB = 'chat.db';
const WATCHED_FILES: ReadonlySet<string> = new Set([CHAT_DB, `${CHAT_DB}-wal`]);
const DEBOUNCE_MS = 500;
const SAFETY_POLL_MS = 60 * 1_000;
const CALL_TIMEOUT_MS = 60 * 1_000;
// The retry delay after a failed pass: 5 seconds, doubling for each further failure in a row, up to 5 minutes.
const FIRST_RETRY_MS = 5 * 1_000;
const MAX_RETRY_MS = 5 * 60 * 1_000;
// How long a message with no chat link yet holds back the rows after it before it is skipped.
const CHAT_LINK_WAIT_MS = 2 * 60 * 1_000;

export class MessageSync {
  private readonly contacts: ContactsBook;
  private readonly changes = new ChangeScan();
  // The watermark (the last ROWID the bridge confirmed) and any history load, saved with the change cursor.
  private readonly history: HistoryState;
  // When each message after the watermark with no chat link yet was first read, by ROWID (memory only).
  private readonly unlinkedSince = new Map<number, number>();
  private readonly captions: CaptionQueue;
  private readonly syncHealth: SyncHealth;
  // The Messages folder's watch (under the folder's own name) and each watched file's.
  private readonly watchers = new Map<string, FSWatcher>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = FIRST_RETRY_MS;
  private passing: Promise<void> | undefined;
  private queued = false;
  private stopped = false;
  // A reset the owner asked for runs at the next pass's start.
  private resetAsked = false;
  // The counts of this pass's confirmed calls, logged as one line when it ends.
  private passCounts: SyncCounts = {};
  // Aborted by stop(), cancelling the call in progress.
  private readonly stopping = new AbortController();
  // While the Mac sleeps: triggers are ignored, a pending retry is dropped, and a pass in progress stops after its
  // current call.
  private suspended = false;
  private readonly suspend = (): void => {
    this.suspended = true;
    clearTimeout(this.retryTimer);
    this.syncHealth.suspended();
  };
  // Waking from sleep releases the triggers and starts a pass for the rows written meanwhile.
  private readonly resume = (): void => {
    this.suspended = false;
    this.trigger();
  };

  constructor(private readonly options: MessageSyncOptions) {
    this.contacts = new ContactsBook(options.contactsDir);
    const { userDataDir, bridgeUrl, onCloudCopy, logger } = options;
    this.history = new HistoryState({ userDataDir, bridgeUrl, onCloudCopy, logger, changedAt: () => this.changes.cursor });
    const { captioning = () => CAPTIONING_OFF, captionWaitMs: waitMs, captionerSearchPath: searchPath } = options;
    this.captions = new CaptionQueue({ choice: captioning, waitMs, searchPath, logger, onSettled: () => this.trigger() });
    this.syncHealth = new SyncHealth({ errorAfterMs: options.syncErrorAfterMs ?? SYNC_ERROR_AFTER_MS, onChange: () => options.onHealth?.() });
  }

  get health(): SyncHealthView {
    return this.syncHealth.view;
  }

  /** Undefined until the watermark is known. */
  get cloudCopy(): CloudCopyView | undefined {
    return this.history.view;
  }

  /** Runs at the next pass's start (at once, when no pass runs). */
  reset(): void {
    this.resetAsked = true;
    this.trigger();
  }

  /** Fixes the watermark at once, so any row written after this is sent. */
  start(): void {
    const watermark = this.attempt('reading the sync watermark', () => this.startingWatermark());
    this.options.logger.info(`message sync started after ROWID ${watermark ?? '-'}`);
    this.ensureMessagesWatch();
    this.pollTimer = setInterval(() => this.trigger(), this.options.pollMs ?? SAFETY_POLL_MS);
    this.options.power?.on('suspend', this.suspend);
    this.options.power?.on('resume', this.resume);
    // The file watches only take effect once the event loop next polls, so the first pass waits for that: a row
    // written meanwhile is then read by the pass, and any later one fires a watch.
    setImmediate(() => this.trigger());
  }

  /** Cancels the call in progress and waits for its pass to settle. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping.abort();
    this.captions.stop();
    this.syncHealth.stop();
    this.options.power?.removeListener('suspend', this.suspend);
    this.options.power?.removeListener('resume', this.resume);
    for (const watcher of this.watchers.values()) watcher.close();
    clearInterval(this.pollTimer);
    clearTimeout(this.debounceTimer);
    clearTimeout(this.retryTimer);
    await this.passing;
  }

  /** Runs a pass now (in place of a pending retry), or once the pass in progress ends; nothing while stopped or asleep. */
  trigger(): void {
    if (this.stopped || this.suspended) return;
    clearTimeout(this.retryTimer);
    if (this.passing) {
      this.queued = true;
      return;
    }
    this.passing = this.runPasses().finally(() => (this.passing = undefined));
  }

  // A failed pass retries after the backoff delay; a timed-out or slept one reruns at once on a trigger queued meanwhile,
  // so a hung call cannot hold up sync. The delay doubles either way.
  private async runPasses(): Promise<void> {
    do {
      this.queued = false;
      const startedAt = Date.now();
      const outcome = await this.passOrLog();
      this.syncHealth.passEnded(outcome === 'confirmed', startedAt);
      if (outcome === 'confirmed') continue;
      if (outcome === 'failed' || !this.queued) {
        this.retryLater();
        return;
      }
      this.backOff();
    } while (this.queued && !this.stopped && !this.suspended);
  }

  // Logs one counts line per pass, from confirmed calls only, so a retried chunk is never counted twice.
  private async passOrLog(): Promise<Outcome> {
    this.passCounts = {};
    try {
      return await this.pass();
    } catch (error) {
      this.options.logger.error(syncFailureLine(error));
      return 'failed';
    } finally {
      const line = countsLine(this.passCounts);
      if (line !== undefined) this.options.logger.info(line);
    }
  }

  // Order: re-set a failed folder watch, any reset, the moved-backwards check, new rows, then changes; each step runs
  // only if the ones before were confirmed and sync is still running.
  private async pass(): Promise<Outcome> {
    this.ensureMessagesWatch();
    const reset = this.resetAsked ? await this.resetCopy() : 'confirmed';
    if (reset !== 'confirmed' || this.stopped || this.suspended) return reset;
    this.withChatDb((chatDb) => this.history.checkMoved(chatDb));
    const outcome = await this.sendNewRows();
    return outcome !== 'confirmed' || this.stopped || this.suspended ? outcome : this.sendChanges();
  }

  // A replayed backlog row's state is not taken as confirmed: the bridge does not rewrite a message it already holds, so
  // the change scan still sends its changes.
  private async sendNewRows(): Promise<Outcome> {
    for (;;) {
      const chunk = this.readChunk(this.currentWatermark());
      if (chunk === undefined) {
        this.history.caughtUp();
        return 'confirmed';
      }
      const called = await this.sendChunk(chunk);
      if (called.outcome !== 'confirmed') return called.outcome;
      this.changes.inserted(chunk.sentMessages.filter((row) => !this.history.inBacklog(row.rowid)));
      this.advanceWatermark(chunk);
      if (!chunk.more || this.stopped || this.suspended) return 'confirmed';
    }
  }

  // Calls run in order, each once the one before is confirmed; the cursor is saved when a call moves it.
  private async sendChanges(): Promise<Outcome> {
    const watermark = this.currentWatermark();
    for (let after = this.changes.start(); ; ) {
      const call = this.readChanges(watermark, after);
      if (call === undefined) return 'confirmed';
      const outcome = call.push ? (await this.sendChunk(call.push)).outcome : 'confirmed';
      if (outcome !== 'confirmed') return outcome;
      if (this.changes.confirm(call)) this.history.save();
      if (!call.more || this.stopped || this.suspended) return 'confirmed';
      after = call.position;
    }
  }

  // A chunk with no call counts as confirmed; its counts join the pass's once confirmed.
  private async sendChunk(chunk: RowRange & Pick<Chunk, 'input' | 'counts'>): Promise<Called<PushMessagesResult | undefined>> {
    const called = chunk.input ? await this.sendCall(chunk.input, chunk) : { outcome: 'confirmed' as const, answer: undefined };
    if (called.outcome === 'confirmed') addCounts(this.passCounts, chunk.counts);
    return called;
  }

  private sendCall(input: PushMessagesInput, range: RowRange): Promise<Called<PushMessagesResult>> {
    const line = (answer: PushMessagesResult, durationMs: number): string => pushedLine(range, input, answer, durationMs);
    return this.callBridge((signal) => this.options.push(input, signal), `message sync call for ${rowsOf(range)}`, line);
  }

  // Wipe until empty, then reload from ROWID 0. chat.db is read first, so a failed read leaves the reset asked; rows
  // written during the wipe are above the target and follow as live rows. A wipe cut short by sleep stays asked and
  // showing, and runs again on waking.
  private async resetCopy(): Promise<Outcome> {
    this.currentWatermark();
    const target = this.withChatDb((chatDb) => chatDb.maxRowid());
    this.resetAsked = false;
    this.history.resetStarted();
    const wiped = await this.wipeCopy();
    if (wiped === 'slept') {
      this.resetAsked = true;
      return wiped;
    }
    this.history.resetEnded(wiped === 'done' ? target : undefined);
    if (wiped !== 'done') return wiped;
    this.changes.forgetConfirmed();
    this.unlinkedSince.clear();
    this.captions.clear();
    return 'confirmed';
  }

  // 'done' once the cloud copy is empty; 'confirmed' when sync stopped first, 'slept' when the Mac slept first.
  private async wipeCopy(): Promise<Outcome | 'done'> {
    while (!this.stopped && !this.suspended) {
      const call = await this.callBridge((signal) => this.options.wipe(signal), 'message sync wipe call', wipedLine);
      if (call.outcome !== 'confirmed') return call.outcome;
      if (call.answer.done) return 'done';
    }
    return this.stopped ? 'confirmed' : 'slept';
  }

  // A confirmed call resets the retry delay.
  private async callBridge<T>(call: (signal: AbortSignal) => Promise<T>, action: string, line: (answer: T, durationMs: number) => string): Promise<Called<T>> {
    const startedAt = Date.now();
    const timeout = AbortSignal.timeout(this.options.callTimeoutMs ?? CALL_TIMEOUT_MS);
    const signal = AbortSignal.any([timeout, this.stopping.signal]);
    let answer: T;
    try {
      answer = await settledOrAbandoned(call(signal), timeout);
    } catch (error) {
      this.options.logger.error(syncFailureLine(callFailure(error, signal), action));
      // A call refused for another API version is not retried: sync holds until it is started anew.
      if (error instanceof ApiVersionMismatchError) this.stopped = true;
      return { outcome: timeout.aborted && !isRefusal(error) ? 'timedOut' : 'failed' };
    }
    this.retryMs = FIRST_RETRY_MS;
    this.options.logger.info(line(answer, Date.now() - startedAt));
    return { outcome: 'confirmed', answer };
  }

  // None once stopped or asleep: waking triggers a pass anyway.
  private retryLater(): void {
    if (this.stopped || this.suspended) return;
    this.retryTimer = setTimeout(() => this.trigger(), this.retryMs);
    this.backOff();
  }

  private backOff(): void {
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  // Read now when sync could not read it at start.
  private currentWatermark(): number {
    return this.history.watermark ?? this.startingWatermark();
  }

  // Also forgets the passed rows' chat-link waits and captions.
  private advanceWatermark({ lastRowid }: Chunk): void {
    this.history.advance(lastRowid);
    for (const unlinked of this.unlinkedSince.keys()) if (unlinked <= lastRowid) this.unlinkedSince.delete(unlinked);
    this.captions.forgetThrough(lastRowid);
  }

  // Stops before the first row that holds back the rest (retried later), never a history load's backlog row. An unlinked
  // message past its wait, or in the backlog, is read and skipped.
  private readChunk(watermark: number): Chunk | undefined {
    return this.withChatDb((chatDb) => {
      const read = chatDb.rowsAfter(watermark, MAX_MESSAGES_PER_CALL);
      const attachments = chatDb.attachments(read.filter(isMessageRow).map(({ rowid }) => rowid));
      const held = read.findIndex((row) => !this.history.inBacklog(row.rowid) && this.holdsBack(row, attachments.get(row.rowid) ?? []));
      const rows = held === -1 ? read : read.slice(0, held);
      return this.chunk(rows, read.length === MAX_MESSAGES_PER_CALL && held === -1, chatDb, attachments);
    });
  }

  // An unlinked message still within its wait, or a linked one whose attachments are being captioned.
  private holdsBack(row: ChatDbRow, attachments: ChatDbAttachment[]): boolean {
    if (isUnlinked(row)) return this.awaitingChatLink(row.rowid);
    return isMessageRow(row) && isLinked(row) && this.captions.holds(row.rowid, captionedAttachments(row, attachments));
  }

  private readChanges(watermark: number, after: ChangePosition): ChangeCall | undefined {
    return this.withChatDb((chatDb) => this.changes.next(chatDb, watermark, after));
  }

  // The wait counts from when the message was first read.
  private awaitingChatLink(rowid: number): boolean {
    const since = this.unlinkedSince.get(rowid) ?? Date.now();
    this.unlinkedSince.set(rowid, since);
    return Date.now() - since < (this.options.chatLinkWaitMs ?? CHAT_LINK_WAIT_MS);
  }

  // Messages and reactions in ROWID order. A call cut short at the body limit covers the rows up to its last item; the
  // rest are read next.
  private chunk(rows: ChatDbRow[], more: boolean, chatDb: ChatDb, attachments: Map<number, ChatDbAttachment[]>): Chunk | undefined {
    const first = rows[0];
    const last = rows.at(-1);
    if (first === undefined || last === undefined) return undefined;
    const linked = rows.filter(isLinked).filter(isMessageRow);
    const messages = linked.flatMap((row) => sentRow(row, attachments.get(row.rowid), this.captions.captions(row.rowid)) ?? []);
    const items = [...messages, ...rows.flatMap((row) => reactionRow(row) ?? [])].sort((a, b) => a.rowid - b.rowid);
    const call = items.length > 0 ? pushInput(items, chatDb, this.contacts.current()) : undefined;
    const input = call?.input;
    const sentMessageCount = input?.messages.length ?? 0;
    const sentReactionCount = input?.reactions?.length ?? 0;
    const sent = items.slice(0, sentMessageCount + sentReactionCount);
    const cut = sent.length < items.length;
    const lastRowid = cut ? (sent.at(-1) as SentRow | ReactionRow).rowid : last.rowid;
    const covered = (row: ChatDbRow): boolean => row.rowid <= lastRowid;
    const sentMessages = messages.slice(0, sentMessageCount);
    const range = { firstRowid: first.rowid, lastRowid };
    const counts: SyncCounts = {
      ...unsentCounts(linked.filter(covered), sentMessages),
      tapbacksOverLimits: rows.filter((row) => isTapback(row) && covered(row)).length - sentReactionCount,
      noChatLink: rows.filter((row) => isUnlinked(row) && covered(row)).length,
      ...withheldCounts(sentMessages),
      ...trimmedCounts(call?.trims ?? []),
    };
    return { ...range, more: cut || more, input, sentMessages, counts };
  }

  // The saved watermark and change cursor for this bridge; with none saved, a fresh history load up to chat.db's
  // highest ROWID, saved at once.
  private startingWatermark(): number {
    const saved = this.history.saved();
    if (saved !== undefined) {
      this.changes.startAt(saved.changedAt);
      return this.history.resume(saved);
    }
    return this.withChatDb((chatDb) => {
      this.changes.startAt(chatDb.maxChangedAt() ?? Date.now());
      this.history.restart(chatDb.maxRowid(), false);
      return 0;
    });
  }

  // Called at start and on every pass, so a watch that failed is set again later.
  private ensureMessagesWatch(): void {
    if (!this.stopped && !this.watchers.has(this.options.messagesDir)) this.attempt('watching the Messages folder', () => this.watchMessages());
  }

  // The folder watch (FSEvents) misses in-place writes to files Messages holds open; a per-file watch (kqueue) sees
  // them, and is set again when the folder watch sees the file created or replaced.
  private watchMessages(): void {
    const { messagesDir } = this.options;
    const folder = watch(messagesDir, (_event, file) => {
      if (file === null || !WATCHED_FILES.has(file)) return;
      this.watchFile(file);
      this.debounce();
    });
    folder.on('error', (error) => this.options.logger.error(syncFailureLine(error, 'watching the Messages folder')));
    this.watchers.set(messagesDir, folder);
    for (const file of WATCHED_FILES) this.watchFile(file);
  }

  // A file not there yet is watched once the folder's watch sees it appear.
  private watchFile(file: string): void {
    this.watchers.get(file)?.close();
    this.watchers.delete(file);
    if (this.stopped) return;
    try {
      const watcher = watch(join(this.options.messagesDir, file), () => this.debounce());
      watcher.on('error', () => watcher.close());
      this.watchers.set(file, watcher);
    } catch {
      // Missing for now.
    }
  }

  private debounce(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.trigger(), DEBOUNCE_MS);
  }

  // A failed start step is logged; the safety poll and later passes carry on without it.
  private attempt<T>(action: string, step: () => T): T | undefined {
    try {
      return step();
    } catch (error) {
      this.options.logger.error(syncFailureLine(error, action));
      return undefined;
    }
  }

  private withChatDb<T>(read: (chatDb: ChatDb) => T): T {
    const chatDb = new ChatDb(join(this.options.messagesDir, CHAT_DB));
    try {
      return read(chatDb);
    } finally {
      chatDb.close();
    }
  }
}

// Only real messages are sent as messages: system rows (item_type) and tapbacks or other associated rows are not.
function isMessageRow({ itemType, associatedMessageType }: ChatDbRow): boolean {
  return itemType === 0 && associatedMessageType === 0;
}

// A message Messages hasn't filed under a chat yet (no chat_message_join row).
function isUnlinked(row: ChatDbRow): boolean {
  return isMessageRow(row) && row.chatGuid === null;
}

// Rejects at the timeout even where the call ignores its signal (a session renewal), so a hung call holds up a pass no
// longer than that. Stopping only cancels the call: the pass waits for it to settle, so two passes never overlap.
function settledOrAbandoned<T>(call: Promise<T>, timeout: AbortSignal): Promise<T> {
  const abandoned = new Promise<never>((_resolve, reject) => timeout.addEventListener('abort', () => reject(timeout.reason as Error), { once: true }));
  return Promise.race([call, abandoned]);
}

// The bridge's refusal when it answered one, else the abort reason (timeout or stop), else the error itself.
function callFailure(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted && !isRefusal(error) ? (signal.reason as unknown) : error;
}

// Privacy: bridge refusals name only a path, a status or API versions; any other error (node:sqlite's can quote row
// data) only its class.
function syncFailureLine(error: unknown, action = 'message sync'): string {
  if (isRefusal(error)) return failureLine(action, error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return `${action} failed: ${error instanceof Error ? error.name : typeof error}${typeof code === 'string' ? ` (${code})` : ''}`;
}
