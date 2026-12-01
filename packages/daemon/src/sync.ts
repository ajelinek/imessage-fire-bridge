// Live message sync (F005), with no Electron in it: while the app is Linked, new chat.db rows go to the bridge's cloud
// copy. Triggers: watches for chat.db and chat.db-wal changes (debounced), a safety poll, starting (becoming Linked) and
// waking from sleep; while the Mac sleeps the watch and poll are held. One pass runs at a time; a trigger during a pass
// queues one more. Each pass reads the rows after the watermark in ROWID order, skips system and tapback rows and rows
// on no service it knows (the watermark still passes them), and sends the rest with their chats in chunks, one call at
// a time, each of at most 200 messages and a body of at most 1 MiB; the watermark advances, and is saved, only once
// the bridge has confirmed a call. With no saved watermark for this bridge, sync starts at chat.db's highest ROWID, so
// nothing older is sent. Log lines carry counts, ROWIDs, durations and error classes only: never text, handles, names
// or GUIDs.
import { readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { MAX_TEXT_LENGTH } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedChat, SyncedMessage } from '../../function/src/router.js';
import { decodeAttributedBody } from './attributed-body.js';
import { ChatDb, type ChatDbRow } from './chat-db.js';
import { ContactsBook, type ContactNames } from './contacts.js';
import { ApiVersionMismatchError, BridgeRefusalError } from './link.js';
import { failureLine, type Logger } from './logger.js';
import { isOneTimeCode } from './one-time-code.js';

/** The system's sleep ('suspend') and wake ('resume') notices, as Electron's powerMonitor gives them. */
export type PowerEvents = {
  on(event: 'suspend' | 'resume', listener: () => void): unknown;
  removeListener(event: 'suspend' | 'resume', listener: () => void): unknown;
};
/**
 * Where sync reads the Mac's Messages and Contacts and keeps its watermark; the safety poll's interval, which tests
 * set; and the system's power notices (no sleep hold when omitted).
 */
export type MessageSyncPaths = { messagesDir: string; contactsDir: string; userDataDir: string; pollMs?: number; power?: PowerEvents };
export type MessageSyncOptions = MessageSyncPaths & {
  /** The bridge the watermark belongs to. */
  bridgeUrl: URL;
  logger: Logger;
  /** sync.pushMessages on the bridge; resolves once the bridge has stored the call. */
  push: (input: PushMessagesInput) => Promise<unknown>;
};
/** A message row with its chat link (the only kind sent). */
type LinkedRow = ChatDbRow & { chatId: number; chatGuid: string };
/**
 * A linked row with the service it is stored on, for the message and for its chat, and the text it is stored with and
 * whether that text was withheld (resolved once, as it is read).
 */
type SentRow = LinkedRow & { messageService: SyncedMessage['service']; chatStoredService: SyncedChat['service'] } & MessageText;
/** A message's stored text, and whether the row held a text that is withheld (stored as null): unreadable or too long. */
type MessageText = { storedText: string | null; textWithheld: boolean };
/**
 * What one chunk of rows read: the first and last ROWIDs it covers, whether more rows may follow, and the call for its
 * messages.
 */
type Chunk = { firstRowid: number; lastRowid: number; more: boolean; input: PushMessagesInput | undefined };

const CHAT_DB = 'chat.db';
const WATCHED_FILES: ReadonlySet<string> = new Set([CHAT_DB, `${CHAT_DB}-wal`]);
const DEBOUNCE_MS = 500;
const SAFETY_POLL_MS = 60 * 1_000;
// Rows per call: the bridge takes up to 200 messages per call.
const CHUNK_ROWS = 200;
// A call's body (its input as JSON, in UTF-8, as the app's tRPC client sends it) is at most 1 MiB.
const MAX_CALL_BODY_BYTES = 1_048_576;
const WATERMARK_FILE = 'message-sync.json';
// chat.style for a group chat.
const GROUP_STYLE = 43;
// The services the cloud copy stores, as chat.db names them; MMS is derived (an SMS in a group or with an attachment).
const SERVICES: ReadonlySet<string> = new Set<SyncedMessage['service']>(['iMessage', 'RCS', 'SMS']);
// The object-replacement character Messages puts in a message's text where an attachment goes.
const ATTACHMENT_PLACEHOLDER = '\uFFFC';

export class MessageSync {
  private readonly contacts: ContactsBook;
  // The last ROWID the bridge confirmed; undefined until chat.db could first be read.
  private watermark: number | undefined;
  // The Messages folder's watch (under the folder's own name) and each watched file's.
  private readonly watchers = new Map<string, FSWatcher>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private passing: Promise<void> | undefined;
  private queued = false;
  private stopped = false;
  // While the Mac sleeps: triggers are ignored, and a pass in progress stops after its current call.
  private suspended = false;
  private readonly suspend = (): void => {
    this.suspended = true;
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

  /** Stops the watch, the poll, the power notices and any queued pass, and waits for the pass in progress. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.options.power?.removeListener('suspend', this.suspend);
    this.options.power?.removeListener('resume', this.resume);
    for (const watcher of this.watchers.values()) watcher.close();
    clearInterval(this.pollTimer);
    clearTimeout(this.debounceTimer);
    await this.passing;
  }

  /** Runs a pass now, or once the pass in progress ends; nothing while stopped or asleep. */
  trigger(): void {
    if (this.stopped || this.suspended) return;
    if (this.passing) {
      this.queued = true;
      return;
    }
    this.passing = this.runPasses().finally(() => (this.passing = undefined));
  }

  // A failed pass is logged and tried again on the next trigger, from the watermark.
  private async runPasses(): Promise<void> {
    do {
      this.queued = false;
      try {
        await this.pass();
      } catch (error) {
        this.options.logger.error(syncFailureLine(error));
      }
    } while (this.queued && !this.stopped && !this.suspended);
  }

  private async pass(): Promise<void> {
    this.watermark ??= this.startingWatermark();
    for (;;) {
      const chunk = this.readChunk(this.watermark);
      if (chunk === undefined) return;
      if (chunk.input) await this.sendChunk(chunk, chunk.input);
      this.watermark = chunk.lastRowid;
      this.saveWatermark(chunk.lastRowid);
      if (!chunk.more || this.stopped || this.suspended) return;
    }
  }

  private async sendChunk({ firstRowid, lastRowid }: Chunk, input: PushMessagesInput): Promise<void> {
    const startedAt = Date.now();
    await this.options.push(input);
    const counts = `messages=${input.messages.length} chats=${input.chats.length}`;
    this.options.logger.info(`message sync pushed rows ${firstRowid}-${lastRowid}: ${counts} in ${Date.now() - startedAt}ms`);
  }

  // The rows after the watermark up to the first message with no chat link yet (retried on a later pass).
  private readChunk(watermark: number): Chunk | undefined {
    const chatDb = this.openChatDb();
    try {
      const read = chatDb.rowsAfter(watermark, CHUNK_ROWS);
      const unlinked = read.findIndex((row) => isMessageRow(row) && row.chatGuid === null);
      const rows = unlinked === -1 ? read : read.slice(0, unlinked);
      return this.chunk(rows, read.length === CHUNK_ROWS && unlinked === -1, chatDb);
    } finally {
      chatDb.close();
    }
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
    this.logWithheld(sent);
    return { firstRowid: first.rowid, lastRowid, more: cut || more, input };
  }

  // A message on no service the cloud copy stores is skipped (the watermark still passes it), so it never holds up later ones.
  private logSkipped(count: number, firstRowid: number, lastRowid: number): void {
    const noun = count === 1 ? 'message' : 'messages';
    this.options.logger.info(`message sync skipped ${count} ${noun} with an unknown service in rows ${firstRowid}-${lastRowid}`);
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

// One call: the first of these messages, in order, whose call body stays within the limit (always at least one), and
// each of their chats, with the chat's newest sentAt in the call; namesUnknown when the Contacts couldn't be read, so
// the bridge keeps the names it has. The body is counted as it grows (callBytesAdded).
function pushInput(rows: SentRow[], chatDb: ChatDb, names: ContactNames): PushMessagesInput {
  const input: PushMessagesInput = { messages: [], chats: [], ...(names.readable ? {} : { namesUnknown: true }) };
  const chats = new Map<string, SyncedChat>();
  let bytes = jsonBytes(input);
  for (const row of rows) {
    const message = syncedMessage(row, names);
    const known = chats.get(row.chatGuid);
    const chat = known ?? syncedChat(row, chatDb.participants(row.chatId).map(storedHandle), names);
    const added = callBytesAdded(message, chat, known === undefined);
    if (input.messages.length > 0 && bytes + added > MAX_CALL_BODY_BYTES) break;
    bytes += added;
    chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, row.sentAt ?? 0) || null;
    chats.set(row.chatGuid, chat);
    input.messages.push(message);
  }
  input.chats = [...chats.values()];
  return input;
}

// The bytes a message adds to a call's body, and its chat's when new to the call (at its longest lastMessageAt), with commas.
function callBytesAdded(message: SyncedMessage, chat: SyncedChat, newChat: boolean): number {
  return jsonBytes(message) + 1 + (newChat ? jsonBytes({ ...chat, lastMessageAt: Number.MAX_SAFE_INTEGER }) + 1 : 0);
}

// The size in bytes of this value as JSON in UTF-8.
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

// The owner's own messages carry no sender: Messages still sets the other person's handle on them.
function syncedMessage(row: SentRow, names: ContactNames): SyncedMessage {
  const isFromMe = row.isFromMe !== 0;
  const senderHandle = isFromMe || row.handle === null ? null : storedHandle(row.handle);
  const text = row.storedText;
  return {
    messageGuid: row.guid,
    chatGuid: row.chatGuid,
    rowid: row.rowid,
    isFromMe,
    senderHandle,
    senderName: senderHandle === null ? null : names.nameFor(senderHandle),
    service: row.messageService,
    text,
    isOtp: isOneTimeCode({ senderHandle, text }),
    sentAt: row.sentAt,
    deliveredAt: row.deliveredAt,
    readAt: row.readAt,
    error: row.error,
  };
}

// A handle as the cloud copy stores it: chat.db's handle.id, with an email (it holds an @) lowercased; phones as-is.
function storedHandle(handle: string): string {
  return handle.includes('@') ? handle.toLowerCase() : handle;
}

// The service a row is stored on: the message's own when it is one the cloud copy stores, else its chat's (or the
// other way round for the chat); undefined when neither is, and the row is skipped.
function storedService({ service, chatService }: ChatDbRow, chatFirst = false): SyncedMessage['service'] | undefined {
  const candidates = chatFirst ? [chatService, service] : [service, chatService];
  return candidates.find((candidate): candidate is SyncedMessage['service'] => candidate !== null && SERVICES.has(candidate));
}

// The row with its stored services, or undefined for a row on no service the cloud copy stores (skipped). A message's
// service: an SMS in a group chat or with an attachment is an MMS.
function sentRow(row: LinkedRow): SentRow | undefined {
  const service = storedService(row);
  const chatStoredService = storedService(row, true);
  if (service === undefined || chatStoredService === undefined) return undefined;
  const isMms = service === 'SMS' && (row.chatStyle === GROUP_STYLE || row.hasAttachments !== 0);
  return { ...row, messageService: isMms ? 'MMS' : service, chatStoredService, ...messageText(row) };
}

// The one place a message's text is derived from its row: the text column, or when that is empty the decoded
// attributedBody, with attachment placeholders removed and spaces kept; no text left is null (a photo, say). The text
// is withheld (null) when an attributedBody that should hold it does not decode, or when it is over the bridge's limit.
function messageText({ text, attributedBody }: ChatDbRow): MessageText {
  const raw = text || decodeAttributedBody(attributedBody);
  const derived = raw?.replaceAll(ATTACHMENT_PLACEHOLDER, '') || null;
  const textWithheld = (raw === null && attributedBody !== null) || (derived?.length ?? 0) > MAX_TEXT_LENGTH;
  return { storedText: textWithheld ? null : derived, textWithheld };
}

// A group is named by its own name; a one-to-one chat by the other person's Contacts name.
function syncedChat(row: SentRow, handles: string[], names: ContactNames): SyncedChat {
  const isGroup = row.chatStyle === GROUP_STYLE;
  const [onlyHandle] = handles;
  const displayName = isGroup ? row.chatName || null : onlyHandle === undefined ? null : names.nameFor(onlyHandle);
  return {
    chatGuid: row.chatGuid,
    service: row.chatStoredService,
    isGroup,
    displayName,
    participants: handles.map((handle) => ({ handle, name: names.nameFor(handle) })),
    participantHandles: handles,
    lastMessageAt: null,
  };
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

// Bridge refusals name only a path, a status or API versions; any other error (node:sqlite's can quote row data) only its class.
function syncFailureLine(error: unknown, action = 'message sync'): string {
  if (error instanceof BridgeRefusalError || error instanceof ApiVersionMismatchError) return failureLine(action, error);
  const code = (error as { code?: unknown } | undefined)?.code;
  return `${action} failed: ${error instanceof Error ? error.name : typeof error}${typeof code === 'string' ? ` (${code})` : ''}`;
}
