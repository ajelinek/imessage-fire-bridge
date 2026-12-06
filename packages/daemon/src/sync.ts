// Live message sync (F005), with no Electron in it: while the app is Linked, new chat.db rows go to the bridge's cloud
// copy. Triggers: watches for chat.db and chat.db-wal changes (debounced), a safety poll, starting (becoming Linked)
// and waking from sleep (a folder watch that failed at start is set again by a later pass, F007); while the Mac sleeps
// the watch and poll are held. One pass runs at a time; a trigger during a
// pass queues one more; a failed pass is retried after 5 seconds, doubling per failure in a row up to 5 minutes (a
// confirmed call resets it), or at once on any earlier trigger. A call with no answer within the sync call timeout is
// abandoned and fails as any call does, but a trigger during it makes it again at once. Each pass reads the rows after
// the watermark in ROWID order, skips system rows, attached rows other than tapbacks, rows on no service it knows and
// rows with a Messages ID or chat GUID the bridge refuses (F007) (the watermark passes them), stops before a message with no chat
// link yet (retried later; skipped and counted after waiting 2 minutes) or (F008) before a new message whose
// attachments are being captioned while captioning is on (caption-queue.ts: sent once its captions settle, within 2
// minutes; never a history load's or rebuild's backlog row, which is sent with its attachments' metadata and no
// caption, as every row is while captioning is off), and sends the rest with their chats (each
// tapback as a reaction, F006), in chunks, one call at a time, each of at most 200 rows and a body of at most 1 MiB;
// the watermark advances, and is saved, only once the bridge has confirmed a call. With no saved watermark for this
// bridge, or one from F005 or F006 (history never loaded), sync loads the whole history (F007, history-state.ts): the
// same passes from ROWID 0, where a row at or below the load's target is not waited for; rows written meanwhile follow
// the backlog. A rebuild (F007) asked for, or one the rebuild schedule says is due, starts at the next pass: once
// history-state.ts has saved its wiping phase with the watermark 0, the pass makes the bridge's wipe calls (sync.wipe),
// one at a time, until the cloud copy is empty, before any push call; then the reload runs as a load does. Before the
// new rows, each pass checks whether chat.db moved backwards from the watermark (history-state.ts). After the new rows,
// each pass sends the changes to rows at or below the watermark (F006, sync-changes.ts) in calls of their own; the
// change cursor is saved with the watermark. Log lines carry counts, ROWIDs, durations and error classes only
// (sync-log.ts): never text, handles, names, GUIDs or emoji; a call's count lines are logged once the bridge confirms
// it, never on each retry. F023: each pass's outcome, with its start time, goes to the sync's health (sync-health.ts:
// the last confirmed pass, and a failure that persists past the sync error threshold), which the menu-bar status reads.
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import { CaptionQueue } from './caption-queue.js';
import { CAPTIONING_OFF, type CaptioningChoice } from './captioning-setting.js';
import { ChatDb, type ChangePosition, type ChatDbAttachment, type ChatDbRow } from './chat-db.js';
import { ContactsBook } from './contacts.js';
import { HistoryState, neverLoaded, storedFewer, type CloudCopyView, type RebuildDue } from './history-state.js';
import { ApiVersionMismatchError, isRefusal } from './link.js';
import { failureLine, type Logger } from './logger.js';
import { ChangeScan, type ChangeCall } from './sync-changes.js';
import { SYNC_ERROR_AFTER_MS, SyncHealth, type SyncHealthView } from './sync-health.js';
import { pushedLine, rowsOf, skippedLines, trimmedLines, unlinkedLines, unsentLines, wipedLine, withheldLines, type RowRange } from './sync-log.js';
import { captionedAttachments, isLinked, isTapback, pushInput, reactionRow, sentRow, type ReactionRow, type SentRow } from './sync-payload.js';

/** The system's sleep ('suspend') and wake ('resume') notices, as Electron's powerMonitor gives them. */
export type PowerEvents = {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener(event: 'suspend' | 'resume', listener: () => void): unknown;
};
/**
 * Where sync reads the Mac's Messages and Contacts and keeps its watermark; the safety poll's interval, the sync call
 * timeout, the wait for a chat link and (F008) for a message's captions, and the captioner's search path, which tests
 * set; the system's power notices (no sleep hold when omitted); and
 * the time the app reads as now for the rebuild schedule and a load's finish time (F007; Date.now when omitted); and
 * (F023) how long sync fails with no confirmed pass before the status says so (a minute when omitted).
 */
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
  now?: () => number;
};
export type MessageSyncOptions = MessageSyncPaths & {
  /** The bridge the watermark belongs to. */
  bridgeUrl: URL;
  logger: Logger;
  /** sync.pushMessages on the bridge; resolves once the bridge has stored the call, and is cancelled by the signal. */
  push: (input: PushMessagesInput, signal: AbortSignal) => Promise<PushMessagesResult>;
  /** sync.wipe on the bridge (F007); resolves once the bridge has deleted the call's documents, or is cancelled. */
  wipe: (signal: AbortSignal) => Promise<WipeResult>;
  /** Each change to the cloud-copy line the menu shows (F007). */
  onCloudCopy?: (view: CloudCopyView) => void;
  /** Whether the rebuild schedule says a rebuild is due (F007), checked at each pass's start; never when omitted. */
  rebuildDue?: RebuildDue;
  /** The owner's captioning choice now (F008); captioning is off when omitted. */
  captioning?: () => CaptioningChoice;
  /** Each change to the sync's health (F023): its last confirmed pass, or whether it is failing. */
  onHealth?: () => void;
};
/**
 * What one chunk of rows read: the first and last ROWIDs it covers, the Messages ID of its last row, whether more rows
 * may follow, the call for its messages and the rows of the messages it sends, and its skipped, withheld and trimmed
 * count lines, logged once that call is confirmed.
 */
type Chunk = RowRange & { lastGuid: string | undefined; more: boolean; input: PushMessagesInput | undefined; sentMessages: SentRow[]; lines: string[] };
/** How a pass (or one of its calls) ended: confirmed, failed, or abandoned at the sync call timeout. */
type Outcome = 'confirmed' | 'failed' | 'timedOut';
/** How a bridge call ended: confirmed, with its answer, or not. */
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
  // The change cursor, and the change states the bridge confirmed (F006).
  private readonly changes = new ChangeScan();
  // The watermark (the last ROWID the bridge confirmed; unknown until chat.db could first be read), with any history
  // load (F007), saved with the change cursor.
  private readonly history: HistoryState;
  // When each message after the watermark with no chat link yet was first read, by ROWID (memory only).
  private readonly unlinkedSince = new Map<number, number>();
  // The captions the messages after the watermark wait for (F008, memory only).
  private readonly captions: CaptionQueue;
  // The last confirmed pass and whether sync fails persistently (F023, memory only).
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
  // A rebuild was asked for (F007): it starts at the next pass's start.
  private rebuildAsked = false;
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
    const { userDataDir, bridgeUrl, onCloudCopy, now, logger } = options;
    this.history = new HistoryState({ userDataDir, bridgeUrl, onCloudCopy, now, logger, changedAt: () => this.changes.cursor });
    const { captioning = () => CAPTIONING_OFF, captionWaitMs: waitMs, captionerSearchPath: searchPath } = options;
    this.captions = new CaptionQueue({ choice: captioning, waitMs, searchPath, logger, onSettled: () => this.trigger() });
    this.syncHealth = new SyncHealth({ errorAfterMs: options.syncErrorAfterMs ?? SYNC_ERROR_AFTER_MS, onChange: () => options.onHealth?.() });
  }

  /** The sync's health for the menu-bar status (F023): its last confirmed pass, and whether it is failing. */
  get health(): SyncHealthView {
    return this.syncHealth.view;
  }

  /** What the menu's cloud-copy line shows (F007); undefined until the watermark is known. */
  get cloudCopy(): CloudCopyView | undefined {
    return this.history.view;
  }

  /** Whether a rebuild runs (F007): its wipe or its reload. */
  get rebuilding(): boolean {
    return this.history.rebuilding;
  }

  /** Asks for a rebuild (F007): it starts at the next pass's start (at once, when none runs), unless one runs by then. */
  rebuild(): void {
    this.rebuildAsked = true;
    this.trigger();
  }

  /** Fixes where sync starts (at once, so a row written after this is sent), starts the watch and poll, and runs a
   * pass. */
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

  /**
   * Stops the watch, the poll, the power notices, any captioning (F008) and any queued pass or retry, and waits for the
   * pass in progress.
   */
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

  /** Runs a pass now (in place of a pending retry), or once the pass in progress ends; nothing while stopped or
   * asleep. */
  trigger(): void {
    if (this.stopped || this.suspended) return;
    clearTimeout(this.retryTimer);
    if (this.passing) {
      this.queued = true;
      return;
    }
    this.passing = this.runPasses().finally(() => (this.passing = undefined));
  }

  // A failed pass is logged and tried again from the watermark after the retry delay (a trigger queued during it does
  // not cut the delay short), but a pass whose call was abandoned at the timeout runs again at once on a trigger queued
  // meanwhile, so a hung call cannot hold up sync; the delay doubles either way. Each pass's outcome goes to the health.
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

  // How the pass ended; a failure is logged.
  private async passOrLog(): Promise<Outcome> {
    try {
      return await this.pass();
    } catch (error) {
      this.options.logger.error(syncFailureLine(error));
      return 'failed';
    }
  }

  // A Messages folder watch that failed at start is set again (F007 Q7). A rebuild asked for, or one the schedule says
  // is due (with no alert), starts, and while its wipe is pending, only wipe calls are made; then the moved-backwards
  // check, the new rows, then the changes, unless the calls before did not all go through or sync stopped meanwhile.
  private async pass(): Promise<Outcome> {
    this.ensureMessagesWatch();
    if (this.rebuildAsked || this.history.rebuildDue(this.options.rebuildDue)) this.startRebuild();
    const wiped = await this.wipeCopy();
    if (wiped !== 'confirmed' || this.history.wiping) return wiped;
    this.withChatDb((chatDb) => this.history.checkMoved(chatDb));
    const outcome = await this.sendNewRows();
    return outcome !== 'confirmed' || this.stopped || this.suspended ? outcome : this.sendChanges();
  }

  // The rows after the watermark, a chunk at a time; the watermark passes each chunk once its call is confirmed. With
  // nothing left to send, a history load is done. A replayed backlog row's state is not taken as confirmed: the bridge
  // does not rewrite a message it already holds, so the change scan still sends its changes. A fresh load's call on its
  // first attempt that the bridge stored fewer messages of than it carried found messages already stored.
  private async sendNewRows(): Promise<Outcome> {
    for (;;) {
      const chunk = this.readChunk(this.currentWatermark());
      if (chunk === undefined) {
        this.history.caughtUp();
        return 'confirmed';
      }
      const firstAttempt = chunk.input !== undefined && this.history.attempt(chunk);
      const called = await this.sendChunk(chunk);
      if (called.outcome !== 'confirmed') return called.outcome;
      this.changes.inserted(chunk.sentMessages.filter((row) => !this.history.inBacklog(row.rowid)));
      this.advanceWatermark(chunk, firstAttempt && storedFewer(chunk.input, called.answer));
      if (!chunk.more || this.stopped || this.suspended) return 'confirmed';
    }
  }

  // The scan's calls, in order, each once the one before it is confirmed, and its count lines logged once it is; the
  // cursor is saved when a call moves it.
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

  // How the chunk's call (when it has one: then with the bridge's answer), or a change call, ended; once it is
  // confirmed, its count lines are logged.
  private async sendChunk(chunk: RowRange & Pick<Chunk, 'input' | 'lines'>): Promise<Called<PushMessagesResult | undefined>> {
    const called = chunk.input ? await this.sendCall(chunk.input, chunk) : { outcome: 'confirmed' as const, answer: undefined };
    if (called.outcome === 'confirmed') for (const line of chunk.lines) this.options.logger.info(line);
    return called;
  }

  // How the push call over this ROWID range ended; a confirmed one is logged with its ROWID range and counts (the
  // bridge's dropped count among them), a failed one by its ROWID range.
  private sendCall(input: PushMessagesInput, range: RowRange): Promise<Called<PushMessagesResult>> {
    const line = (answer: PushMessagesResult, durationMs: number): string => pushedLine(range, input, answer, durationMs);
    return this.callBridge((signal) => this.options.push(input, signal), `message sync call for ${rowsOf(range)}`, line);
  }

  // While a rebuild's wipe is pending (F007): wipe calls, one at a time, each once the one before it is confirmed, until
  // the bridge has emptied the cloud copy; none once sync stops or the Mac sleeps.
  private async wipeCopy(): Promise<Outcome> {
    while (this.history.wiping && !this.stopped && !this.suspended) {
      const call = await this.callBridge((signal) => this.options.wipe(signal), 'message sync wipe call', wipedLine);
      if (call.outcome !== 'confirmed') return call.outcome;
      this.history.wiped(call.answer);
    }
    return 'confirmed';
  }

  // A rebuild (asked for or due) starts, unless one runs: from the watermark 0 up to chat.db's highest ROWID now, keeping no
  // confirmed change state, chat-link wait or (F008) caption. The history state is read first when sync could not read it at start.
  private startRebuild(): void {
    this.currentWatermark();
    const target = this.withChatDb((chatDb) => chatDb.maxRowid());
    this.rebuildAsked = false;
    if (!this.history.rebuild(target)) return;
    this.changes.forgetConfirmed();
    this.unlinkedSince.clear();
    this.captions.clear();
  }

  // How this bridge call ended: a confirmed one resets the retry delay and is logged with its line; a failed call is
  // logged as this action, and an abandoned one (timed out or stopped) by why it was abandoned, and either leaves a
  // rebuild unfinished until a call is confirmed.
  private async callBridge<T>(call: (signal: AbortSignal) => Promise<T>, action: string, line: (answer: T, durationMs: number) => string): Promise<Called<T>> {
    const startedAt = Date.now();
    const timeout = AbortSignal.timeout(this.options.callTimeoutMs ?? CALL_TIMEOUT_MS);
    const signal = AbortSignal.any([timeout, this.stopping.signal]);
    let answer: T;
    try {
      answer = await settledOrAbandoned(call(signal), timeout);
    } catch (error) {
      this.options.logger.error(syncFailureLine(callFailure(error, signal), action));
      this.history.callFailed();
      // A call refused for another API version is not retried: sync holds until it is started anew.
      if (error instanceof ApiVersionMismatchError) this.stopped = true;
      return { outcome: timeout.aborted && !isRefusal(error) ? 'timedOut' : 'failed' };
    }
    this.retryMs = FIRST_RETRY_MS;
    this.options.logger.info(line(answer, Date.now() - startedAt));
    return { outcome: 'confirmed', answer };
  }

  // One retry after the delay, which doubles for the next failure in a row; none once stopped or asleep (waking
  // triggers a pass anyway).
  private retryLater(): void {
    if (this.stopped || this.suspended) return;
    this.retryTimer = setTimeout(() => this.trigger(), this.retryMs);
    this.backOff();
  }

  // Doubles the retry delay, up to its cap.
  private backOff(): void {
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  // The watermark, read (with the change cursor) when sync could not read it at start.
  private currentWatermark(): number {
    return this.history.watermark ?? this.startingWatermark();
  }

  // The bridge confirmed the chunk's rows (by its call, when it had one; finding messages already stored, or not): the
  // watermark passes them, saved with its row's Messages ID, and their chat-link waits and (F008) captions are forgotten.
  private advanceWatermark({ lastRowid, lastGuid, input }: Chunk, alreadyStored: boolean): void {
    this.history.advance(lastRowid, lastGuid, { called: input !== undefined, alreadyStored });
    for (const unlinked of this.unlinkedSince.keys()) if (unlinked <= lastRowid) this.unlinkedSince.delete(unlinked);
    this.captions.forgetThrough(lastRowid);
  }

  // The rows after the watermark, with their messages' attachments (F008), up to the first row that holds back the rows
  // after it (retried on a later pass): never one in a history load's backlog. A message with no chat link yet past its
  // wait, or in the backlog, is read with them, and skipped.
  private readChunk(watermark: number): Chunk | undefined {
    return this.withChatDb((chatDb) => {
      const read = chatDb.rowsAfter(watermark, MAX_MESSAGES_PER_CALL);
      const attachments = chatDb.attachments(read.filter(isMessageRow).map(({ rowid }) => rowid));
      const held = read.findIndex((row) => !this.history.inBacklog(row.rowid) && this.holdsBack(row, attachments.get(row.rowid) ?? []));
      const rows = held === -1 ? read : read.slice(0, held);
      return this.chunk(rows, read.length === MAX_MESSAGES_PER_CALL && held === -1, chatDb, attachments);
    });
  }

  // Whether this row holds back the rows after it: a message with no chat link yet still within its wait, or (F008) a
  // linked one whose attachments are being captioned.
  private holdsBack(row: ChatDbRow, attachments: ChatDbAttachment[]): boolean {
    if (isUnlinked(row)) return this.awaitingChatLink(row.rowid);
    return isMessageRow(row) && isLinked(row) && this.captions.holds(row.rowid, captionedAttachments(row, attachments));
  }

  // The scan's next call after this position.
  private readChanges(watermark: number, after: ChangePosition): ChangeCall | undefined {
    return this.withChatDb((chatDb) => this.changes.next(chatDb, watermark, after));
  }

  // Whether this message with no chat link yet is still within its wait, counted from when it was first read.
  private awaitingChatLink(rowid: number): boolean {
    const since = this.unlinkedSince.get(rowid) ?? Date.now();
    this.unlinkedSince.set(rowid, since);
    return Date.now() - since < (this.options.chatLinkWaitMs ?? CHAT_LINK_WAIT_MS);
  }

  // The chunk of these rows (more when rows may follow them) and the call for their messages, with their attachments
  // and any captions made for them (F008), and their tapbacks' reactions, in ROWID order. A call cut short at the body
  // limit covers the rows up to its last item; the rest are read next.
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
    const lines = [
      ...unsentLines(linked.filter(covered), sentMessages, range),
      ...skippedLines(rows.filter((row) => isTapback(row) && covered(row)).length - sentReactionCount, "beyond the bridge's limits", range, 'tapback'),
      ...unlinkedLines(rows.filter((row) => isUnlinked(row) && covered(row))),
      ...withheldLines(sentMessages),
      ...trimmedLines(call?.trims ?? []),
    ];
    return { ...range, lastGuid: rows.find((row) => row.rowid === lastRowid)?.guid, more: cut || more, input, sentMessages, lines };
  }

  // The saved watermark and change cursor for this bridge; or else chat.db's newest change time (now when none has
  // changed) for a missing cursor, and with no watermark, or one history was never loaded for (F005, F006), a history
  // load up to chat.db's highest ROWID, saved at once.
  private startingWatermark(): number {
    const saved = this.history.saved();
    if (saved?.changedAt !== undefined && !neverLoaded(saved)) {
      this.changes.startAt(saved.changedAt);
      return this.history.resume(saved);
    }
    return this.withChatDb((chatDb) => {
      this.changes.startAt(saved?.changedAt ?? chatDb.maxChangedAt() ?? Date.now());
      return this.history.begin(saved, chatDb.maxRowid());
    });
  }

  // Watches the Messages folder unless it is watched already (or sync stopped): at start, and again on a later pass
  // when that failed (F007 Q7); a failure is logged.
  private ensureMessagesWatch(): void {
    if (!this.stopped && !this.watchers.has(this.options.messagesDir)) this.attempt('watching the Messages folder', () => this.watchMessages());
  }

  // The folder's watch (FSEvents) sees chat.db and its WAL created or replaced, but not written in place while held
  // open, as Messages holds them; a watch on each file (kqueue) sees every write, and is set again when the file is
  // created or replaced.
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

  // A start step that fails is logged; the safety poll and later passes carry on without it (a later pass sets a failed
  // folder watch again).
  private attempt<T>(action: string, step: () => T): T | undefined {
    try {
      return step();
    } catch (error) {
      this.options.logger.error(syncFailureLine(error, action));
      return undefined;
    }
  }

  // Reads chat.db, closing it however the read ends.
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

// The call's outcome, or the timeout's reason once it passes, wherever the call is waiting (a session renewal takes no
// signal), so a hung call holds up the pass, and stop(), no longer than the timeout. Stopping only cancels the call:
// the pass waits for it to settle, so two passes never overlap.
function settledOrAbandoned<T>(call: Promise<T>, timeout: AbortSignal): Promise<T> {
  const abandoned = new Promise<never>((_resolve, reject) => timeout.addEventListener('abort', () => reject(timeout.reason as Error), { once: true }));
  return Promise.race([call, abandoned]);
}

// What ended a failed call: the bridge's refusal when it answered one, or else why the call was abandoned (its signal's
// reason: a TimeoutError, or stopping), or else the error itself.
function callFailure(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted && !isRefusal(error) ? (signal.reason as unknown) : error;
}

// Bridge refusals name only a path, a status or API versions; any other error (node:sqlite's can quote row data) only
// its class.
function syncFailureLine(error: unknown, action = 'message sync'): string {
  if (isRefusal(error)) return failureLine(action, error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return `${action} failed: ${error instanceof Error ? error.name : typeof error}${typeof code === 'string' ? ` (${code})` : ''}`;
}
