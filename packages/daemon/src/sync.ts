// Live message sync (F005), with no Electron in it: while the app is Linked, new chat.db rows go to the bridge's cloud
// copy. Triggers: watches for chat.db and chat.db-wal changes (debounced), a safety poll, starting (becoming Linked) and
// waking from sleep; while the Mac sleeps the watch and poll are held. One pass runs at a time; a trigger during a pass
// queues one more; a failed pass is retried after 5 seconds, doubling per failure in a row up to 5 minutes (a confirmed
// call resets it), or at once on any earlier trigger. A call with no answer within the sync call timeout is abandoned
// and fails as any call does, but a trigger during it makes it again at once. Each pass reads the rows after the
// watermark in ROWID order, skips system and tapback rows and rows on no service it knows (the watermark still passes
// them), stops before a message with no chat link yet (retried on later passes; once it has waited 2 minutes it is
// skipped and counted instead), and sends the rest with their chats in chunks, one call at a time, each of at most 200
// messages and a body of at most 1 MiB; the watermark advances, and is saved, only once the bridge has confirmed a
// call. With no saved watermark for this bridge, sync starts at chat.db's highest ROWID, so nothing older is sent. Log
// lines carry counts, ROWIDs, durations and error classes only: never text, handles, names or GUIDs.
import { readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { PushMessagesInput } from '../../function/src/router.js';
import { ChatDb, type ChatDbRow } from './chat-db.js';
import { ContactsBook } from './contacts.js';
import { ApiVersionMismatchError, BridgeRefusalError } from './link.js';
import { failureLine, type Logger } from './logger.js';
import { pushInput, sentRow, type LinkedRow, type SentRow } from './sync-payload.js';

/** The system's sleep ('suspend') and wake ('resume') notices, as Electron's powerMonitor gives them. */
export type PowerEvents = {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener(event: 'suspend' | 'resume', listener: () => void): unknown;
};
/**
 * Where sync reads the Mac's Messages and Contacts and keeps its watermark; the safety poll's interval, the sync call
 * timeout and the wait for a chat link, which tests set; and the system's power notices (no sleep hold when omitted).
 */
export type MessageSyncPaths = {
  messagesDir: string;
  contactsDir: string;
  userDataDir: string;
  pollMs?: number;
  callTimeoutMs?: number;
  chatLinkWaitMs?: number;
  power?: PowerEvents;
};
export type MessageSyncOptions = MessageSyncPaths & {
  /** The bridge the watermark belongs to. */
  bridgeUrl: URL;
  logger: Logger;
  /** sync.pushMessages on the bridge; resolves once the bridge has stored the call, and is cancelled by the signal. */
  push: (input: PushMessagesInput, signal: AbortSignal) => Promise<unknown>;
};
/**
 * What one chunk of rows read: the first and last ROWIDs it covers, whether more rows may follow, and the call for its
 * messages.
 */
type Chunk = { firstRowid: number; lastRowid: number; more: boolean; input: PushMessagesInput | undefined };
/** How a pass (or one of its calls) ended: confirmed, failed, or abandoned at the sync call timeout. */
type Outcome = 'confirmed' | 'failed' | 'timedOut';

const CHAT_DB = 'chat.db';
const WATCHED_FILES: ReadonlySet<string> = new Set([CHAT_DB, `${CHAT_DB}-wal`]);
const DEBOUNCE_MS = 500;
const SAFETY_POLL_MS = 60 * 1_000;
const CALL_TIMEOUT_MS = 60 * 1_000;
// Rows per call: the bridge takes up to 200 messages per call.
const CHUNK_ROWS = 200;
// The retry delay after a failed pass: 5 seconds, doubling for each further failure in a row, up to 5 minutes.
const FIRST_RETRY_MS = 5 * 1_000;
const MAX_RETRY_MS = 5 * 60 * 1_000;
// How long a message with no chat link yet holds back the rows after it before it is skipped.
const CHAT_LINK_WAIT_MS = 2 * 60 * 1_000;
const WATERMARK_FILE = 'message-sync.json';

export class MessageSync {
  private readonly contacts: ContactsBook;
  // The last ROWID the bridge confirmed; undefined until chat.db could first be read.
  private watermark: number | undefined;
  // When each message after the watermark with no chat link yet was first read, by ROWID (memory only).
  private readonly unlinkedSince = new Map<number, number>();
  // The Messages folder's watch (under the folder's own name) and each watched file's.
  private readonly watchers = new Map<string, FSWatcher>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryMs = FIRST_RETRY_MS;
  private passing: Promise<void> | undefined;
  private queued = false;
  private stopped = false;
  // Aborted by stop(), cancelling the call in progress.
  private readonly stopping = new AbortController();
  // While the Mac sleeps: triggers are ignored, a pending retry is dropped, and a pass in progress stops after its
  // current call.
  private suspended = false;
  private readonly suspend = (): void => {
    this.suspended = true;
    clearTimeout(this.retryTimer);
  };
  // Waking from sleep releases the triggers and starts a pass for the rows written meanwhile.
  private readonly resume = (): void => {
    this.suspended = false;
    this.trigger();
  };

  constructor(private readonly options: MessageSyncOptions) {
    this.contacts = new ContactsBook(options.contactsDir);
  }

  /** Fixes where sync starts (at once, so a row written after this is sent), starts the watch and poll, and runs a pass. */
  start(): void {
    this.watermark = this.attempt('reading the sync watermark', () => this.startingWatermark());
    this.options.logger.info(`message sync started after ROWID ${this.watermark ?? '-'}`);
    this.attempt('watching the Messages folder', () => this.watchMessages());
    this.pollTimer = setInterval(() => this.trigger(), this.options.pollMs ?? SAFETY_POLL_MS);
    this.options.power?.on('suspend', this.suspend);
    this.options.power?.on('resume', this.resume);
    // The file watches only take effect once the event loop next polls, so the first pass waits for that: a row
    // written meanwhile is then read by the pass, and any later one fires a watch.
    setImmediate(() => this.trigger());
  }

  /** Stops the watch, the poll, the power notices and any queued pass or retry, and waits for the pass in progress. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopping.abort();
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

  // A failed pass is logged and tried again from the watermark after the retry delay (a trigger queued during it does
  // not cut the delay short), but a pass whose call was abandoned at the timeout runs again at once on a trigger queued
  // meanwhile, so a hung call cannot hold up sync; the delay doubles either way.
  private async runPasses(): Promise<void> {
    do {
      this.queued = false;
      const outcome = await this.passOrLog();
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

  private async pass(): Promise<Outcome> {
    this.watermark ??= this.startingWatermark();
    for (;;) {
      const chunk = this.readChunk(this.watermark);
      if (chunk === undefined) return 'confirmed';
      const outcome = chunk.input ? await this.sendChunk(chunk, chunk.input) : 'confirmed';
      if (outcome !== 'confirmed') return outcome;
      this.advanceWatermark(chunk.lastRowid);
      if (!chunk.more || this.stopped || this.suspended) return 'confirmed';
    }
  }

  // How the call ended; a confirmed one resets the retry delay; a failed call is logged by its ROWID range, and an
  // abandoned one (timed out or stopped) by why it was abandoned.
  private async sendChunk({ firstRowid, lastRowid }: Chunk, input: PushMessagesInput): Promise<Outcome> {
    const startedAt = Date.now();
    const timeout = AbortSignal.timeout(this.options.callTimeoutMs ?? CALL_TIMEOUT_MS);
    const signal = AbortSignal.any([timeout, this.stopping.signal]);
    try {
      await settledOrAbandoned(this.options.push(input, signal), timeout);
    } catch (error) {
      this.options.logger.error(syncFailureLine(callFailure(error, signal), `message sync call for rows ${firstRowid}-${lastRowid}`));
      // A call refused for another API version is not retried: sync holds until it is started anew.
      if (error instanceof ApiVersionMismatchError) this.stopped = true;
      return timeout.aborted && !isRefusal(error) ? 'timedOut' : 'failed';
    }
    this.retryMs = FIRST_RETRY_MS;
    const counts = `messages=${input.messages.length} chats=${input.chats.length}`;
    this.options.logger.info(`message sync pushed rows ${firstRowid}-${lastRowid}: ${counts} in ${Date.now() - startedAt}ms`);
    return 'confirmed';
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

  // The bridge confirmed the rows up to this ROWID: the watermark passes them, and their chat-link waits are forgotten.
  private advanceWatermark(rowid: number): void {
    this.watermark = rowid;
    this.saveWatermark(rowid);
    for (const unlinked of this.unlinkedSince.keys()) if (unlinked <= rowid) this.unlinkedSince.delete(unlinked);
  }

  // The rows after the watermark up to the first message with no chat link yet still within its wait (retried on a
  // later pass); one past its wait is read with them, and skipped.
  private readChunk(watermark: number): Chunk | undefined {
    const chatDb = this.openChatDb();
    try {
      const read = chatDb.rowsAfter(watermark, CHUNK_ROWS);
      const held = read.findIndex((row) => isUnlinked(row) && this.awaitingChatLink(row.rowid));
      const rows = held === -1 ? read : read.slice(0, held);
      return this.chunk(rows, read.length === CHUNK_ROWS && held === -1, chatDb);
    } finally {
      chatDb.close();
    }
  }

  // Whether this message with no chat link yet is still within its wait, counted from when it was first read.
  private awaitingChatLink(rowid: number): boolean {
    const since = this.unlinkedSince.get(rowid) ?? Date.now();
    this.unlinkedSince.set(rowid, since);
    return Date.now() - since < (this.options.chatLinkWaitMs ?? CHAT_LINK_WAIT_MS);
  }

  // The chunk of these rows (more when rows may follow them) and the call for their messages. A call cut short at the
  // body limit covers the rows up to its last message; the rest are read next.
  private chunk(rows: ChatDbRow[], more: boolean, chatDb: ChatDb): Chunk | undefined {
    const first = rows[0];
    const last = rows.at(-1);
    if (first === undefined || last === undefined) return undefined;
    const linked = rows.filter((row): row is LinkedRow => isMessageRow(row) && row.chatId !== null && row.chatGuid !== null);
    const messages = linked.flatMap((row) => sentRow(row) ?? []);
    const input = messages.length > 0 ? pushInput(messages, chatDb, this.contacts.current()) : undefined;
    const sent = messages.slice(0, input?.messages.length);
    const cut = sent.length < messages.length;
    const lastRowid = cut ? (sent.at(-1) as SentRow).rowid : last.rowid;
    const covered = linked.filter((row) => row.rowid <= lastRowid).length;
    if (sent.length < covered) this.logSkipped(covered - sent.length, first.rowid, lastRowid);
    this.logUnlinked(rows.filter((row) => isUnlinked(row) && row.rowid <= lastRowid));
    this.logWithheld(sent);
    return { firstRowid: first.rowid, lastRowid, more: cut || more, input };
  }

  // A message on no service the cloud copy stores is skipped (the watermark still passes it), so it never holds up later ones.
  private logSkipped(count: number, firstRowid: number, lastRowid: number): void {
    const noun = count === 1 ? 'message' : 'messages';
    this.options.logger.info(`message sync skipped ${count} ${noun} with an unknown service in rows ${firstRowid}-${lastRowid}`);
  }

  // A message still with no chat link past its wait is skipped (the watermark passes it), so it never stalls sync; it
  // is counted by ROWID.
  private logUnlinked(rows: ChatDbRow[]): void {
    if (rows.length === 0) return;
    const counted = rows.length === 1 ? '1 message' : `${rows.length} messages`;
    this.options.logger.info(`message sync skipped ${counted} with no chat link: rows ${rows.map(({ rowid }) => rowid).join(', ')}`);
  }

  // A message whose text is withheld is still sent (with text null), so it never stalls sync; it is counted by ROWID.
  private logWithheld(rows: SentRow[]): void {
    const rowids = rows.filter((row) => row.textWithheld).map((row) => row.rowid);
    if (rowids.length === 0) return;
    const counted = rowids.length === 1 ? '1 message without its text' : `${rowids.length} messages without their text`;
    this.options.logger.info(`message sync stored ${counted}: rows ${rowids.join(', ')}`);
  }

  // The saved watermark for this bridge, or else chat.db's highest ROWID, saved at once.
  private startingWatermark(): number {
    const saved = savedWatermark(this.watermarkPath(), this.options.bridgeUrl);
    if (saved !== undefined) return saved;
    const chatDb = this.openChatDb();
    try {
      const rowid = chatDb.maxRowid();
      this.saveWatermark(rowid);
      return rowid;
    } finally {
      chatDb.close();
    }
  }

  private saveWatermark(rowid: number): void {
    const path = this.watermarkPath();
    writeFileSync(`${path}.tmp`, JSON.stringify({ baseUrl: this.options.bridgeUrl.href, rowid }));
    renameSync(`${path}.tmp`, path);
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

  // A start step that fails is logged; the safety poll and later passes carry on without it.
  private attempt<T>(action: string, step: () => T): T | undefined {
    try {
      return step();
    } catch (error) {
      this.options.logger.error(syncFailureLine(error, action));
      return undefined;
    }
  }

  private openChatDb(): ChatDb {
    return new ChatDb(join(this.options.messagesDir, CHAT_DB));
  }

  private watermarkPath(): string {
    return join(this.options.userDataDir, WATERMARK_FILE);
  }
}

// Only real messages are sent: system rows (item_type) and tapbacks or other associated rows are skipped.
function isMessageRow({ itemType, associatedMessageType }: ChatDbRow): boolean {
  return itemType === 0 && associatedMessageType === 0;
}

// A message Messages hasn't filed under a chat yet (no chat_message_join row).
function isUnlinked(row: ChatDbRow): boolean {
  return isMessageRow(row) && row.chatGuid === null;
}

// The saved watermark when it is this bridge's; a missing or unreadable file, or another bridge's, gives none.
function savedWatermark(path: string, bridgeUrl: URL): number | undefined {
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { baseUrl?: unknown; rowid?: unknown };
    return saved.baseUrl === bridgeUrl.href && Number.isSafeInteger(saved.rowid) ? (saved.rowid as number) : undefined;
  } catch {
    return undefined;
  }
}

// The call's outcome, or the timeout's reason once it passes, wherever the call is waiting (a session renewal takes no
// signal), so a hung call holds up the pass, and stop(), no longer than the timeout. Stopping only cancels the call:
// the pass waits for it to settle, so two passes never overlap.
function settledOrAbandoned<T>(call: Promise<T>, timeout: AbortSignal): Promise<T> {
  const abandoned = new Promise<never>((_resolve, reject) => {
    timeout.addEventListener('abort', () => reject(timeout.reason as Error), { once: true });
  });
  return Promise.race([call, abandoned]);
}

// What ended a failed call: the bridge's refusal when it answered one, or else why the call was abandoned (its signal's
// reason: a TimeoutError, or stopping), or else the error itself.
function callFailure(error: unknown, signal: AbortSignal): unknown {
  return signal.aborted && !isRefusal(error) ? (signal.reason as unknown) : error;
}

function isRefusal(error: unknown): error is BridgeRefusalError | ApiVersionMismatchError {
  return error instanceof BridgeRefusalError || error instanceof ApiVersionMismatchError;
}

// Bridge refusals name only a path, a status or API versions; any other error (node:sqlite's can quote row data) only its class.
function syncFailureLine(error: unknown, action = 'message sync'): string {
  if (isRefusal(error)) return failureLine(action, error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return `${action} failed: ${error instanceof Error ? error.name : typeof error}${typeof code === 'string' ? ` (${code})` : ''}`;
}
