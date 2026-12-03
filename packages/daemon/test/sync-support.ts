// F005 and F006 fixtures: the Mac's Messages database and Contacts as the app reads them, built with node:sqlite in temp
// folders the app is pointed at in place of ~/Library/Messages and ~/Library/Application Support/AddressBook, and the
// bridge's cloud copy (messages, chats) read as an administrator on the Firestore emulator; F006's writers (edits, unsends,
// receipts, tapbacks, linked replies) are FixtureMessages methods, and storedMatching waits for a stored message's
// changed fields; F008's attachments are attachment rows joined to their message (message_attachment_join). Only the
// tables and columns the app reads are created. No fixture opens the real chat.db or Contacts.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deleteApp } from 'firebase/app';
import { collection, onSnapshot, type QuerySnapshot } from 'firebase/firestore';
import { expect, vi } from 'vitest';
import { collectionDocuments, deleteDocuments, EMULATOR_OWNER_TOKEN, emulatorApp, type FirestoreDocument } from '../../function/test/support.js';
import type { AppOptions } from '../src/app.js';
import { FixtureContacts } from './contacts-fixture.js';

/** A chat row in the fixture chat.db, with the handles linked to it. */
export type FixtureChat = { rowid: number; guid: string; service: string; handles: FixtureHandle[] };
export type FixtureHandle = { rowid: number; id: string };
/** A message row as written: its ROWID, Messages ID, sent time (epoch ms) and when the test wrote it. */
export type WrittenMessage = { rowid: number; guid: string; sentAtMs: number; writtenAtMs: number };
/** A synced document's fields as plain values: timestamps as Dates, integers as numbers. */
export type SyncedDocument = Record<string, unknown>;
/**
 * A test reader watching the cloud copy: an administrator listener on the messages collection, recording the message
 * IDs present in each snapshot it got, in order, and how many times each message ID was added.
 */
export type CloudCopyReader = { snapshots: Set<string>[]; added: Map<string, number> };
/** The Mac the app syncs from: its Messages database, Contacts, and the app's own data folder, all in temp folders. */
export type MacFixture = {
  messages: FixtureMessages;
  contacts: FixtureContacts;
  /** The launch option that points the app at these folders. */
  appOptions: Required<Pick<AppOptions, 'messageSync'>>;
};
/**
 * A message's text column (null when Messages keeps the text only in attributedBody), its attributedBody blob, whether
 * it has an attachment (cache_has_attachments), its service column when it is not the chat's, and the member who sent
 * it (a handle ID in the chat) when it is not the chat's first; its delivered and read times, the unit its times are
 * written in (Apple-epoch nanoseconds unless given seconds, as older rows hold them), and chatLink false to write the
 * row with no chat link yet (no chat_message_join row; addChatLink writes it), and any other chat.db columns it holds
 * (writeLinked's reply links), and (F008) its attachments, each an attachment row joined to it in the same write (setting
 * cache_has_attachments too).
 */
type MessageOptions = {
  text: string | null;
  attributedBody?: Uint8Array;
  attachment?: boolean;
  service?: string | null;
  fromMe?: boolean;
  from?: string;
  sentAtMs?: number;
  deliveredAtMs?: number;
  readAtMs?: number;
  timeUnit?: AppleTimeUnit;
  chatLink?: boolean;
  columns?: RowColumns;
  attachments?: FixtureAttachment[];
};
/**
 * An attachment row as Messages writes one (F008): its Messages attachment ID, its file's path (filename, which may
 * start with "~"; null while none is known), MIME type and transfer name (null unless given), and hidden for a row
 * Messages hides (hide_attachment).
 */
export type FixtureAttachment = { guid: string; filename: string | null; mimeType?: string | null; transferName?: string | null; hidden?: boolean };
/**
 * A message's links to earlier ones in its chat: the chat's previous message, which Messages names on most rows
 * (reply_to_guid), and for an inline reply the message it answers (thread_originator_guid).
 */
type MessageLinks = { previous: WrittenMessage; inlineReplyTo?: WrittenMessage };
/** A tapback's kind, as the cloud copy names it. */
export type TapbackKind = 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question' | 'emoji';
/** How a tapback addresses its message in associated_message_guid: before its Messages ID ("" for the bare ID). */
export type TapbackReference = 'p:0/' | 'p:1/' | 'bp:' | '';
/**
 * The text of the message a tapback reacts to (its own text quotes it), the tapback's kind (love unless given), how it
 * addresses its message (p:0/ unless given), its emoji, fromMe, and removed for taking back a tapback of that kind.
 */
type TapbackOptions = { quoting: string; kind?: TapbackKind; reference?: TapbackReference; emoji?: string; fromMe?: boolean; removed?: boolean };
/** The message columns an older macOS's chat.db does not have yet (e.g. date_edited, associated_message_emoji). */
export type FixtureMessagesOptions = { missingColumns?: string[] };
/** The message columns an older macOS's chat.db lacks: F006's emoji, edit, unsend and inline-reply columns (F005's stay). */
export const OLDER_MACOS_MISSING_COLUMNS = ['associated_message_emoji', 'date_edited', 'date_retracted', 'thread_originator_guid'];
/** An edit's new body (its text column and attributedBody blob) and its edit time (epoch ms). */
type EditOptions = { text?: string | null; attributedBody?: Uint8Array | null; editedAtMs?: number };
/** A receipt Messages records on a message row: delivered or read. */
type Receipt = 'delivered' | 'read';
/** The unit of chat.db's times: Apple-epoch nanoseconds, or seconds in older rows. */
export type AppleTimeUnit = 'nanoseconds' | 'seconds';
/** A value node:sqlite binds to a statement parameter or reads from a column. */
type SqlValue = string | number | bigint | Uint8Array | null;
/** A message row's own columns, by chat.db's column names. */
type RowColumns = Record<string, SqlValue>;
/**
 * A row's sent time (now unless given), the unit its times are written in, and whether its chat link is written (yes
 * unless false).
 */
type RowTimes = { sentAtMs?: number; unit?: AppleTimeUnit; chatLink?: boolean };

// chat.db's times are nanoseconds (or, in older rows, seconds) from 2001-01-01 (Apple epoch).
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const NS_PER_MS = 1_000_000n;
const MS_PER_SECOND = 1000;
// chat.style for a one-to-one chat and for a group.
const ONE_TO_ONE_STYLE = 45;
const GROUP_STYLE = 43;
// How Messages writes a group's events (message.item_type, with group_action_type).
const MEMBER_ADDED = { item_type: 1, group_action_type: 0 };
const RENAMED = { item_type: 2 };
const MEMBER_LEFT = { item_type: 3, group_action_type: 0 };
const PHOTO_CHANGED = { item_type: 3, group_action_type: 1 };
// How Messages writes each tapback kind: its associated_message_type, and the verb its text starts with (the emoji
// kind's names its emoji). Taking one back is a row of its type plus REMOVED_TAPBACK (3000 to 3006).
const REMOVED_TAPBACK = 1000;
const TAPBACKS: Record<TapbackKind, { type: number; verb: (emoji: string) => string }> = {
  love: { type: 2000, verb: () => 'Loved' },
  like: { type: 2001, verb: () => 'Liked' },
  dislike: { type: 2002, verb: () => 'Disliked' },
  laugh: { type: 2003, verb: () => 'Laughed at' },
  emphasize: { type: 2004, verb: () => 'Emphasized' },
  question: { type: 2005, verb: () => 'Questioned' },
  emoji: { type: 2006, verb: (emoji) => `Reacted ${emoji} to` },
};
// The message column each receipt's time is written in.
const RECEIPT_COLUMNS: Record<Receipt, string> = { delivered: 'date_delivered', read: 'date_read' };
const CHAT_DB_SCHEMA = `
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT NOT NULL);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, service_name TEXT,
    display_name TEXT, chat_identifier TEXT);
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0,
    service TEXT, cache_has_attachments INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, date INTEGER DEFAULT 0, date_delivered INTEGER DEFAULT 0, date_read INTEGER DEFAULT 0,
    error INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0, associated_message_guid TEXT,
    group_title TEXT, group_action_type INTEGER DEFAULT 0, other_handle INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0,
    associated_message_emoji TEXT, thread_originator_guid TEXT, reply_to_guid TEXT);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
  CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER, UNIQUE (chat_id, handle_id));
  CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, mime_type TEXT, transfer_name TEXT,
    hide_attachment INTEGER DEFAULT 0);
  CREATE TABLE message_attachment_join (message_id INTEGER REFERENCES message (ROWID), attachment_id INTEGER REFERENCES attachment (ROWID),
    UNIQUE (message_id, attachment_id));
`;
// Within this long of a row's write, its message is in the cloud copy (F005).
export const SYNC_BUDGET_MS = 5_000;
// How often the cloud copy is read while a test waits for it.
export const CLOUD_COPY_POLL_MS = 100;
// The bridge's line for a sync call; the emulator's log repeats the line's text within one log line.
export const SYNC_PUSHED_PREFIX = 'sync pushed:';
// Fixture handles shared by the F005 tests: Jane's, the number on her Contacts card "(555) 123-4567", and a second
// member's, which has no card.
export const JANE = '+15551234567';
export const GROUP_MEMBER = '+15550001111';

/**
 * The fixture chat.db, kept open for writing as Messages keeps it (WAL mode, so each write also touches chat.db-wal);
 * it writes rows as Messages does: the next ROWID, a new Messages ID and a sent time in Apple-epoch nanoseconds. Its
 * message table lacks any missing columns given, as an older macOS's does.
 */
export class FixtureMessages {
  private readonly db: DatabaseSync;

  constructor(dir: string, { missingColumns = [] }: FixtureMessagesOptions = {}) {
    this.db = new DatabaseSync(join(dir, 'chat.db'));
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(CHAT_DB_SCHEMA);
    for (const column of missingColumns) this.db.exec(`ALTER TABLE message DROP COLUMN ${column}`);
  }

  /** A one-to-one chat with this handle on this service, as Messages files it. */
  oneToOneChat(handleId: string, service = 'iMessage'): FixtureChat {
    return this.chat(ONE_TO_ONE_STYLE, service, [handleId]);
  }

  /**
   * A group chat with these handles on this service, unnamed unless given a name, as Messages files it, with its own
   * generated chat identifier unless given one (F007 TS008's sentinel chat GUID); its messages come from the first.
   */
  groupChat(handleIds: string[], service = 'iMessage', name = '', identifier = `chat${randomUUID().replaceAll('-', '')}`): FixtureChat {
    return this.chat(GROUP_STYLE, service, handleIds, { name, identifier });
  }

  /**
   * Writes a message into this chat as Messages would: from the chat's first handle or the member given, or from the
   * owner (is_from_me; as on the Mac, its handle_id is still the other person's), on the chat's service unless given.
   * Its sent time is now unless given; no delivered or read time, and no attributedBody or attachment unless given;
   * given attachments (F008), their rows are written with it, at once (in one savepoint).
   */
  write(chat: FixtureChat, { attachments = [], ...options }: MessageOptions): WrittenMessage {
    return this.atOnce(() => {
      const written = this.message(chat, { ...options, attachment: options.attachment === true || attachments.length > 0 });
      for (const attached of attachments) this.attach(written, attached);
      return written;
    });
  }

  /**
   * Writes a message into this chat as write does, linked as Messages links it: reply_to_guid the previous message's
   * Messages ID, and thread_originator_guid the answered message's for an inline reply (none for a plain text).
   */
  writeLinked(chat: FixtureChat, { previous, inlineReplyTo }: MessageLinks, options: MessageOptions): WrittenMessage {
    const links = { reply_to_guid: previous.guid, ...(inlineReplyTo === undefined ? {} : { thread_originator_guid: inlineReplyTo.guid }) };
    return this.write(chat, { ...options, columns: { ...options.columns, ...links } });
  }

  /**
   * This message is edited (on the owner's iPhone, say), as Messages records an edit: the row's text and attributedBody
   * become the new body (each null unless given), and date_edited is set to the edit time, now unless given, in
   * Apple-epoch nanoseconds. Returns the edit time (epoch ms).
   */
  edit({ rowid }: WrittenMessage, { text = null, attributedBody = null, editedAtMs = Date.now() }: EditOptions): number {
    this.db.prepare('UPDATE message SET text = ?, attributedBody = ?, date_edited = ? WHERE ROWID = ?').run(text, attributedBody, appleTime(editedAtMs, 'nanoseconds'), rowid);
    return editedAtMs;
  }

  /**
   * The owner unsends this message (from their iPhone, say): the row's text and attributedBody are emptied, and the
   * unsend time, now, is set in date_edited as this macOS writes an unsend, or with retractTime in date_retracted, in
   * Apple-epoch nanoseconds. Returns the unsend time (epoch ms).
   */
  unsend({ rowid }: WrittenMessage, { retractTime = false }: { retractTime?: boolean } = {}): number {
    const unsentAtMs = Date.now();
    const column = retractTime ? 'date_retracted' : 'date_edited';
    this.db.prepare(`UPDATE message SET text = NULL, attributedBody = NULL, ${column} = ? WHERE ROWID = ?`).run(appleTime(unsentAtMs, 'nanoseconds'), rowid);
    return unsentAtMs;
  }

  /**
   * Messages records this message delivered (date_delivered) or read (date_read) at this time, now unless given, in
   * Apple-epoch nanoseconds, or with null sets that time back to unset (0). Returns the receipt time (epoch ms), or null.
   */
  markReceipt(message: WrittenMessage, receipt: Receipt, atMs?: number): number;
  markReceipt(message: WrittenMessage, receipt: Receipt, atMs: null): null;
  markReceipt({ rowid }: WrittenMessage, receipt: Receipt, atMs: number | null = Date.now()): number | null {
    this.db.prepare(`UPDATE message SET ${RECEIPT_COLUMNS[receipt]} = ? WHERE ROWID = ?`).run(appleTime(atMs ?? undefined, 'nanoseconds'), rowid);
    return atMs;
  }

  /** Messages adds this message's chat link (its chat_message_join row), as for one written with no chat link yet. */
  addChatLink(chat: FixtureChat, { rowid, sentAtMs }: WrittenMessage): void {
    this.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)').run(chat.rowid, rowid, appleTime(sentAtMs, 'nanoseconds'));
  }

  /**
   * This member (or with fromMe the owner, on whose row Messages still sets the member's handle) reacts to that message
   * with a tapback of this kind (love unless given): a row attached to the message by its Messages ID after the
   * reference (p:0/ unless given), with its emoji for the emoji kind, whose text quotes the message's (quoting) as
   * Messages writes it; with removed, the row that takes back this member's tapback of that kind.
   */
  tapback(chat: FixtureChat, from: string, target: WrittenMessage, options: TapbackOptions): WrittenMessage {
    const { quoting, kind = 'love', reference = 'p:0/', emoji, fromMe = false, removed = false } = options;
    const columns = {
      ...tapbackColumns(kind, quoting, emoji, removed),
      is_from_me: fromMe ? 1 : 0,
      associated_message_guid: `${reference}${target.guid}`,
      ...(emoji === undefined ? {} : { associated_message_emoji: emoji }),
    };
    return this.row(chat, from, columns);
  }

  /** This member changes the group's photo. */
  changePhoto(chat: FixtureChat, from: string): WrittenMessage {
    return this.row(chat, from, PHOTO_CHANGED);
  }

  /** This member adds a new handle to the group: the handle's chat link, and the row naming it (other_handle). */
  addMember(chat: FixtureChat, from: string, handleId: string): WrittenMessage {
    const [added] = this.link(chat.rowid, chat.service, [handleId]) as [FixtureHandle];
    chat.handles.push(added);
    return this.row(chat, from, { ...MEMBER_ADDED, other_handle: added.rowid });
  }

  /** This member leaves the group: its chat link is removed, and it writes the row saying so. */
  leave(chat: FixtureChat, handleId: string): WrittenMessage {
    const member = this.member(chat, handleId);
    this.db.prepare('DELETE FROM chat_handle_join WHERE chat_id = ? AND handle_id = ?').run(chat.rowid, member.rowid);
    chat.handles.splice(chat.handles.indexOf(member), 1);
    return this.row(chat, member, MEMBER_LEFT);
  }

  /** This member renames the group: the chat's display name changes, and the row carries the new name (group_title). */
  rename(chat: FixtureChat, from: string, name: string): WrittenMessage {
    this.db.prepare('UPDATE chat SET display_name = ? WHERE ROWID = ?').run(name, chat.rowid);
    return this.row(chat, from, { ...RENAMED, group_title: name });
  }

  /** Messages deletes this message: its row and its chat link go. */
  delete(message: Pick<WrittenMessage, 'rowid'>): void {
    this.db.prepare('DELETE FROM chat_message_join WHERE message_id = ?').run(message.rowid);
    this.db.prepare('DELETE FROM message WHERE ROWID = ?').run(message.rowid);
  }

  /** The highest message ROWID, or 0 when there are no messages. */
  newestRowid(): number {
    return Number((this.db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS rowid FROM message').get() as { rowid: number }).rowid);
  }

  /**
   * chat.db is replaced by an older backup of it holding only its first `rows` rows (F007 TS007): every later row and
   * its chat link go, and the message sequence value (sqlite_sequence) is `rows`, so the next row written is `rows` + 1.
   */
  restoreOlderBackup(rows: number): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM chat_message_join WHERE message_id > ?').run(rows);
      this.db.prepare('DELETE FROM message WHERE ROWID > ?').run(rows);
      this.db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'message'").run(rows);
    });
  }

  /** Runs these writes in one transaction, so the app's watch sees all their rows at once (or none, if one throws). */
  transaction<T>(writes: () => T): T {
    this.db.exec('BEGIN');
    try {
      const written = writes();
      this.db.exec('COMMIT');
      return written;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  // The message row write() writes, with no attachment rows.
  private message(chat: FixtureChat, options: Omit<MessageOptions, 'attachments'>): WrittenMessage {
    const {
      text,
      attributedBody,
      attachment = false,
      service = chat.service,
      fromMe = false,
      from,
      sentAtMs,
      deliveredAtMs,
      readAtMs,
      timeUnit = 'nanoseconds',
      chatLink,
      columns: other,
    } = options;
    const columns = {
      ...other,
      text,
      attributedBody: attributedBody ?? null,
      service,
      cache_has_attachments: attachment ? 1 : 0,
      is_from_me: fromMe ? 1 : 0,
      date_delivered: appleTime(deliveredAtMs, timeUnit),
      date_read: appleTime(readAtMs, timeUnit),
    };
    return this.row(chat, from, columns, { sentAtMs, unit: timeUnit, chatLink });
  }

  /** Messages joins this attachment row to this message (F008), as it does for a photo sent with a text. */
  attach({ rowid }: Pick<WrittenMessage, 'rowid'>, { guid, filename, mimeType = null, transferName = null, hidden = false }: FixtureAttachment): void {
    const sql = 'INSERT INTO attachment (guid, filename, mime_type, transfer_name, hide_attachment) VALUES (?, ?, ?, ?, ?)';
    const attachment = this.insert(sql, guid, filename, mimeType, transferName, hidden ? 1 : 0);
    this.db.prepare('INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?, ?)').run(rowid, attachment);
  }

  // Runs these writes at once (a savepoint, so also inside a transaction()), so the app never reads a part of them.
  private atOnce<T>(writes: () => T): T {
    this.db.exec('SAVEPOINT fixture_write');
    try {
      const written = writes();
      this.db.exec('RELEASE fixture_write');
      return written;
    } catch (error) {
      this.db.exec('ROLLBACK TO fixture_write');
      this.db.exec('RELEASE fixture_write');
      throw error;
    }
  }

  // Messages' chat ID: the service, then + for a group or - for one-to-one, then the chat identifier (a group's own,
  // or by default the other person's handle); unnamed unless given a name.
  private chat(style: number, service: string, handleIds: string[], { name = '', identifier = handleIds[0] ?? '' }: { name?: string; identifier?: string } = {}): FixtureChat {
    const isGroup = style === GROUP_STYLE;
    const guid = `${service};${isGroup ? '+' : '-'};${identifier}`;
    const chat = this.insert('INSERT INTO chat (guid, style, service_name, display_name, chat_identifier) VALUES (?, ?, ?, ?, ?)', guid, style, service, name, identifier);
    return { rowid: chat, guid, service, handles: this.link(chat, service, handleIds) };
  }

  // New handle rows for these IDs on this service, each linked to the chat.
  private link(chat: number, service: string, handleIds: string[]): FixtureHandle[] {
    const handles = handleIds.map((id) => ({ rowid: this.insert('INSERT INTO handle (id, service) VALUES (?, ?)', id, service), id }));
    for (const handle of handles) this.db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(chat, handle.rowid);
    return handles;
  }

  // The chat's member with this handle ID, or its first when none is named.
  private member(chat: FixtureChat, handleId?: string): FixtureHandle {
    const member = handleId === undefined ? chat.handles[0] : chat.handles.find(({ id }) => id === handleId);
    if (member === undefined) throw new Error(`no member ${handleId ?? '(first)'} in chat ${chat.guid}`);
    return member;
  }

  // A row in this chat as Messages writes one: the next ROWID, a new Messages ID (unless the columns give one), the
  // sender's handle, the chat's service, the sent time (now unless given) in Apple-epoch nanoseconds unless given
  // another unit, the given columns, and its chat link unless chatLink is false.
  private row(chat: FixtureChat, from: string | FixtureHandle | undefined, columns: RowColumns, { sentAtMs, unit = 'nanoseconds', chatLink = true }: RowTimes = {}): WrittenMessage {
    const writtenAtMs = Date.now();
    const sent = sentAtMs ?? writtenAtMs;
    const guid = typeof columns['guid'] === 'string' ? columns['guid'] : randomUUID().toUpperCase();
    const sender = typeof from === 'object' ? from : this.member(chat, from);
    const values: RowColumns = { guid, handle_id: sender.rowid, service: chat.service, date: appleTime(sent, unit), ...columns };
    const names = Object.keys(values);
    const rowid = this.insert(`INSERT INTO message (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, ...Object.values(values));
    const written = { rowid, guid, sentAtMs: sent, writtenAtMs };
    if (chatLink) this.addChatLink(chat, written);
    return written;
  }

  private insert(sql: string, ...values: SqlValue[]): number {
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }
}

// How Messages writes a tapback of this kind, or with removed the row taking one back: its associated_message_type,
// and its text, which quotes its message's.
function tapbackColumns(kind: TapbackKind, quoting: string, emoji: string | undefined, removed: boolean): RowColumns {
  const { type, verb } = TAPBACKS[kind];
  if (removed) return { associated_message_type: type + REMOVED_TAPBACK, text: `Removed a tapback from \u201c${quoting}\u201d` };
  return { associated_message_type: type, text: `${verb(emoji ?? '')} \u201c${quoting}\u201d` };
}

/**
 * Runs the body on a fresh fixture Mac (Messages, Contacts and app data in temp folders), its chat.db without any
 * missing columns given, and deletes it however the body ends.
 */
export async function withMacFixture(body: (mac: MacFixture) => Promise<void>, options: FixtureMessagesOptions = {}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'daemon-mac-'));
  const [messagesDir, contactsDir, userDataDir] = ['Messages', 'AddressBook', 'userData'].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [messagesDir, contactsDir, userDataDir]) mkdirSync(dir);
  const messages = new FixtureMessages(messagesDir, options);
  const contacts = new FixtureContacts(contactsDir);
  try {
    await body({ messages, contacts, appOptions: { messageSync: { messagesDir, contactsDir, userDataDir } } });
  } finally {
    messages.close();
    contacts.close();
    await rm(root, { recursive: true, force: true });
  }
}

/** Deletes every document in the cloud copy (messages and chats), so a test starts from an empty one. */
export async function clearCloudCopy(): Promise<void> {
  for (const collection of ['messages', 'chats']) await deleteDocuments(await collectionDocuments(collection));
}

/** Deletes these documents from the cloud copy, as an administrator. */
export async function deleteFromCloudCopy(collection: 'messages' | 'chats', ...ids: string[]): Promise<void> {
  await deleteDocuments((await collectionDocuments(collection)).filter((document) => ids.includes(documentId(document))));
}

/**
 * Runs the body with a test reader (signed in as the owner) on this cloud-copy collection, or (F007) on the outbox,
 * that hands each snapshot to onChange, from its first on (the body starts after it); closes the reader however the
 * body ends.
 */
export async function withTestReader<T>(name: 'messages' | 'chats' | 'outbox', onChange: (snapshot: QuerySnapshot) => void, body: () => Promise<T>): Promise<T> {
  const { app, db } = emulatorApp(EMULATOR_OWNER_TOKEN);
  let unsubscribe = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      unsubscribe = onSnapshot(
        collection(db, name),
        (snapshot) => {
          onChange(snapshot);
          resolve();
        },
        reject,
      );
    });
    return await body();
  } finally {
    unsubscribe();
    await deleteApp(app);
  }
}

/** Runs the body with a test reader on the cloud copy's messages, and closes the reader however the body ends. */
export function withCloudCopyReader<T>(body: (reader: CloudCopyReader) => Promise<T>): Promise<T> {
  const reader: CloudCopyReader = { snapshots: [], added: new Map() };
  const record = (snapshot: QuerySnapshot): void => {
    for (const { type, doc } of snapshot.docChanges()) if (type === 'added') reader.added.set(doc.id, (reader.added.get(doc.id) ?? 0) + 1);
    reader.snapshots.push(new Set(snapshot.docs.map(({ id }) => id)));
  };
  return withTestReader('messages', record, () => body(reader));
}

/** Every document in this cloud-copy collection, by document id, as plain values. */
export async function cloudCopy(collection: 'messages' | 'chats'): Promise<Map<string, SyncedDocument>> {
  const documents = await collectionDocuments(collection);
  return new Map(documents.map((document) => [documentId(document), plainFields(document.fields ?? {})]));
}

/**
 * Resolves with this document of the cloud copy once it is there, failing if it is not within the sync budget of
 * `sinceMs`.
 */
export async function syncedWithinBudget(collection: 'messages' | 'chats', id: string, sinceMs: number): Promise<{ document: SyncedDocument; foundAtMs: number }> {
  const document = await vi.waitFor(
    async () => {
      const found = (await cloudCopy(collection)).get(id);
      expect(found, `${collection}/${id} in the cloud copy`).toBeDefined();
      return found as SyncedDocument;
    },
    { timeout: remainingBudgetMs(sinceMs, SYNC_BUDGET_MS), interval: CLOUD_COPY_POLL_MS },
  );
  return { document, foundAtMs: Date.now() };
}

/** How much of this budget, counted from `sinceMs`, is left now (0 once it has passed). */
export function remainingBudgetMs(sinceMs: number, budgetMs: number): number {
  return Math.max(0, sinceMs + budgetMs - Date.now());
}

/**
 * The cloud copy's messages once every one of these texts is there and the test reader has seen each of them, so its
 * counts and snapshots are judged complete; fails if that is not within `budgetMs` of `sinceMs`.
 */
export function caughtUp(reader: CloudCopyReader, texts: WrittenMessage[], sinceMs: number, budgetMs: number): Promise<Map<string, SyncedDocument>> {
  return vi.waitFor(
    async () => {
      const messages = await cloudCopy('messages');
      expect(texts.filter(({ guid }) => !messages.has(guid) || !reader.added.has(guid)).length).toBe(0);
      return messages;
    },
    { timeout: remainingBudgetMs(sinceMs, budgetMs), interval: CLOUD_COPY_POLL_MS },
  );
}

/** The index of every snapshot the reader got in which some text was present while an earlier-written one was not. */
function snapshotsWithAGap(reader: CloudCopyReader, written: WrittenMessage[]): number[] {
  const order = written.map(({ guid }) => guid);
  return reader.snapshots.flatMap((present, index) => {
    const seen = order.filter((guid) => present.has(guid));
    return seen.every((guid, position) => guid === order[position]) ? [] : [index];
  });
}

/**
 * Asserts the cloud copy's messages are exactly the earlier texts and these written ones (each of these added exactly
 * once to the test reader's view), and the reader never saw a text appear before every earlier-written one was present.
 */
export function expectEachStoredOnceInOrder(
  reader: CloudCopyReader,
  messages: Map<string, SyncedDocument>,
  written: WrittenMessage[],
  earlier: WrittenMessage[] = [],
): void {
  const all = [...earlier, ...written];
  expect([...messages.keys()].sort()).toEqual(all.map(({ guid }) => guid).sort());
  expect(written.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
  expect(snapshotsWithAGap(reader, all)).toEqual([]);
}

/** Asserts this earlier text is still stored exactly once, with the same updatedAt as when it was recorded. */
export function expectStillStoredOnce(
  reader: CloudCopyReader,
  messages: Map<string, SyncedDocument>,
  { guid }: WrittenMessage,
  stored: SyncedDocument,
): void {
  expect(reader.added.get(guid)).toBe(1);
  expect(messages.get(guid)?.['updatedAt']).toEqual(stored['updatedAt']);
}

/** An epoch-ms time as chat.db stores it, in Apple-epoch nanoseconds or whole seconds; 0 when there is none. */
function appleTime(epochMs: number | undefined, unit: AppleTimeUnit): bigint {
  if (epochMs === undefined) return 0n;
  const sinceEpochMs = epochMs - APPLE_EPOCH_MS;
  return unit === 'seconds' ? BigInt(Math.floor(sinceEpochMs / MS_PER_SECOND)) : BigInt(sinceEpochMs) * NS_PER_MS;
}

/**
 * How a wait for a stored message is bounded: updatedAt past this earlier document's, and the budget (the sync budget
 * unless given).
 */
type StoredWait = { before?: SyncedDocument; budgetMs?: number };

/**
 * The stored message once it holds these fields (as toMatchObject reads them) and, given how it was stored before, an
 * updatedAt past that one's, failing if that is not within the budget of `sinceMs`.
 */
export function storedMatching(guid: string, fields: SyncedDocument, sinceMs: number, { before, budgetMs = SYNC_BUDGET_MS }: StoredWait = {}): Promise<SyncedDocument> {
  return vi.waitFor(
    async () => {
      const document = (await cloudCopy('messages')).get(guid);
      expect(document).toMatchObject(fields);
      if (before !== undefined) expect(updatedAtMs(document as SyncedDocument)).toBeGreaterThan(updatedAtMs(before));
      return document as SyncedDocument;
    },
    { timeout: remainingBudgetMs(sinceMs, budgetMs), interval: CLOUD_COPY_POLL_MS },
  );
}

/** The stored message once it holds this text, failing if it does not within the sync budget of `sinceMs`. */
export function storedWithText(guid: string, text: string | null, sinceMs: number, wait?: StoredWait): Promise<SyncedDocument> {
  return storedMatching(guid, { text }, sinceMs, wait);
}

/** A stored message's updatedAt, in epoch ms. */
function updatedAtMs(document: SyncedDocument): number {
  return (document['updatedAt'] as Date).getTime();
}

/** These fields of a stored message, for comparing a chosen set of them before and after. */
export function fieldsOf(document: SyncedDocument | undefined, fields: string[]): SyncedDocument {
  return Object.fromEntries(fields.map((field) => [field, document?.[field]]));
}

/** Asserts this value is a stored time within [fromMs, toMs]. */
export function expectTimeBetween(value: unknown, fromMs: number, toMs: number): void {
  expect(value).toBeInstanceOf(Date);
  const ms = (value as Date).getTime();
  expect(ms).toBeGreaterThanOrEqual(fromMs);
  expect(ms).toBeLessThanOrEqual(toMs);
}

function documentId({ name }: FirestoreDocument): string {
  return decodeURIComponent(name.slice(name.lastIndexOf('/') + 1));
}

function plainFields(fields: Record<string, unknown>): SyncedDocument {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, plainValue(value as RestValue)]));
}

type RestValue = {
  nullValue?: null;
  stringValue?: string;
  booleanValue?: boolean;
  integerValue?: string;
  doubleValue?: number;
  timestampValue?: string;
  arrayValue?: { values?: RestValue[] };
  mapValue?: { fields?: Record<string, unknown> };
};

// How each Firestore REST value kind the cloud copy holds reads as a plain value.
const PLAIN_VALUES: { [Kind in keyof RestValue]-?: (value: NonNullable<RestValue[Kind]>) => unknown } = {
  nullValue: () => null,
  stringValue: (value) => value,
  booleanValue: (value) => value,
  integerValue: (value) => Number(value),
  doubleValue: (value) => value,
  timestampValue: (value) => new Date(value),
  arrayValue: ({ values = [] }) => values.map(plainValue),
  mapValue: ({ fields = {} }) => plainFields(fields),
};

function plainValue(value: RestValue): unknown {
  const [kind, inner] = Object.entries(value)[0] as [keyof RestValue, never];
  return PLAIN_VALUES[kind](inner);
}
