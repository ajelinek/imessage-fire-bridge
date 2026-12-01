// F005 fixtures: the Mac's Messages database and Contacts as the app reads them, built with node:sqlite in temp
// folders the app is pointed at in place of ~/Library/Messages and ~/Library/Application Support/AddressBook, and the
// bridge's cloud copy (messages, chats) read as an administrator on the Firestore emulator. Only the tables and
// columns the app reads are created. No fixture opens the real chat.db or Contacts.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, vi } from 'vitest';
import { collectionDocuments, deleteDocuments, type FirestoreDocument } from '../../function/test/support.js';
import type { AppOptions } from '../src/app.js';

/** A chat row in the fixture chat.db, with the handles linked to it. */
export type FixtureChat = { rowid: number; guid: string; service: string; handles: FixtureHandle[] };
export type FixtureHandle = { rowid: number; id: string };
/** A message row as written: its ROWID, Messages ID, sent time (epoch ms) and when the test wrote it. */
export type WrittenMessage = { rowid: number; guid: string; sentAtMs: number; writtenAtMs: number };
export type ContactCard = { first?: string; last?: string; organization?: string; phones?: string[]; emails?: string[] };
/** A synced document's fields as plain values: timestamps as Dates, integers as numbers. */
export type SyncedDocument = Record<string, unknown>;
/** The Mac the app syncs from: its Messages database, Contacts, and the app's own data folder, all in temp folders. */
export type MacFixture = {
  messages: FixtureMessages;
  contacts: FixtureContacts;
  /** The launch option that points the app at these folders. */
  appOptions: Pick<AppOptions, 'messageSync'>;
};
/**
 * A message's text column (null when Messages keeps the text only in attributedBody), its attributedBody blob, whether it
 * has an attachment (cache_has_attachments), and its service column when it is not the chat's.
 */
type MessageOptions = { text: string | null; attributedBody?: Uint8Array; attachment?: boolean; service?: string | null; fromMe?: boolean; sentAtMs?: number };

// chat.db's times are nanoseconds from 2001-01-01 (Apple epoch).
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const NS_PER_MS = 1_000_000n;
// chat.style for a one-to-one chat and for a group.
const ONE_TO_ONE_STYLE = 45;
const GROUP_STYLE = 43;
const CHAT_DB_SCHEMA = `
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT NOT NULL);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, service_name TEXT,
    display_name TEXT, chat_identifier TEXT);
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0,
    service TEXT, cache_has_attachments INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0, date INTEGER DEFAULT 0, date_delivered INTEGER DEFAULT 0, date_read INTEGER DEFAULT 0,
    error INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0, PRIMARY KEY (chat_id, message_id));
  CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER, UNIQUE (chat_id, handle_id));
`;
const ADDRESS_BOOK_SCHEMA = `
  CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT);
  CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
  CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);
`;
// Within this long of a row's write, its message is in the cloud copy (F005).
const SYNC_BUDGET_MS = 5_000;

/**
 * The fixture chat.db, kept open for writing as Messages keeps it (WAL mode, so each write also touches chat.db-wal);
 * it writes rows as Messages does: the next ROWID, a new Messages ID and a sent time in Apple-epoch nanoseconds.
 */
export class FixtureMessages {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'chat.db'));
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(CHAT_DB_SCHEMA);
  }

  /** A one-to-one chat with this handle on this service, as Messages files it. */
  oneToOneChat(handleId: string, service = 'iMessage'): FixtureChat {
    return this.chat(ONE_TO_ONE_STYLE, service, handleId, [handleId]);
  }

  /** An unnamed group chat with these handles on this service, as Messages files it; its messages come from the first. */
  groupChat(handleIds: string[], service = 'iMessage'): FixtureChat {
    return this.chat(GROUP_STYLE, service, `chat${randomUUID().replaceAll('-', '')}`, handleIds);
  }

  /**
   * Writes a message into this chat as Messages would: from the chat's first handle, or from the owner (is_from_me; as
   * on the Mac, its handle_id is still the other person's), on the chat's service unless given. Its sent time is now
   * unless given; no delivered or read time, and no attributedBody or attachment unless given.
   */
  write(chat: FixtureChat, { text, attributedBody, attachment = false, service = chat.service, fromMe = false, sentAtMs }: MessageOptions): WrittenMessage {
    const writtenAtMs = Date.now();
    const sent = sentAtMs ?? writtenAtMs;
    const guid = randomUUID().toUpperCase();
    const handle = chat.handles[0]?.rowid ?? 0;
    const rowid = this.insert(
      'INSERT INTO message (guid, text, attributedBody, handle_id, service, cache_has_attachments, is_from_me, date) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      guid,
      text,
      attributedBody ?? null,
      handle,
      service,
      attachment ? 1 : 0,
      fromMe ? 1 : 0,
      appleNanoseconds(sent),
    );
    this.db.prepare('INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?, ?, ?)').run(chat.rowid, rowid, appleNanoseconds(sent));
    return { rowid, guid, sentAtMs: sent, writtenAtMs };
  }

  close(): void {
    this.db.close();
  }

  // Messages' chat ID: the service, then + for a group or - for one-to-one, then the chat identifier.
  private chat(style: number, service: string, identifier: string, handleIds: string[]): FixtureChat {
    const guid = `${service};${style === GROUP_STYLE ? '+' : '-'};${identifier}`;
    const chat = this.insert('INSERT INTO chat (guid, style, service_name, display_name, chat_identifier) VALUES (?, ?, ?, ?, ?)', guid, style, service, '', identifier);
    const handles = handleIds.map((id) => ({ rowid: this.insert('INSERT INTO handle (id, service) VALUES (?, ?)', id, service), id }));
    for (const handle of handles) this.db.prepare('INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?, ?)').run(chat, handle.rowid);
    return { rowid: chat, guid, service, handles };
  }

  private insert(sql: string, ...values: (string | number | bigint | Uint8Array | null)[]): number {
    return Number(this.db.prepare(sql).run(...values).lastInsertRowid);
  }
}

/** The fixture Contacts: one AddressBook source database under Sources/, written card by card. */
export class FixtureContacts {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    const source = join(dir, 'Sources', randomUUID().toUpperCase());
    mkdirSync(source, { recursive: true });
    this.db = new DatabaseSync(join(source, 'AddressBook-v22.abcddb'));
    this.db.exec(ADDRESS_BOOK_SCHEMA);
  }

  addCard({ first, last, organization, phones = [], emails = [] }: ContactCard): void {
    const owner = this.db.prepare('INSERT INTO ZABCDRECORD (ZFIRSTNAME, ZLASTNAME, ZORGANIZATION) VALUES (?, ?, ?)').run(first ?? null, last ?? null, organization ?? null).lastInsertRowid;
    for (const phone of phones) this.db.prepare('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?, ?)').run(owner, phone);
    for (const email of emails) this.db.prepare('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?, ?)').run(owner, email);
  }

  close(): void {
    this.db.close();
  }
}

/** Runs the body on a fresh fixture Mac (Messages, Contacts and app data in temp folders) and deletes it however the body ends. */
export async function withMacFixture(body: (mac: MacFixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'daemon-mac-'));
  const [messagesDir, contactsDir, userDataDir] = ['Messages', 'AddressBook', 'userData'].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [messagesDir, contactsDir, userDataDir]) mkdirSync(dir);
  const messages = new FixtureMessages(messagesDir);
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

/** Every document in this cloud-copy collection, by document id, as plain values. */
export async function cloudCopy(collection: 'messages' | 'chats'): Promise<Map<string, SyncedDocument>> {
  const documents = await collectionDocuments(collection);
  return new Map(documents.map((document) => [documentId(document), plainFields(document.fields ?? {})]));
}

/** Resolves with this document of the cloud copy once it is there, failing if it is not within the sync budget of `sinceMs`. */
export async function syncedWithinBudget(collection: 'messages' | 'chats', id: string, sinceMs: number): Promise<{ document: SyncedDocument; foundAtMs: number }> {
  const remainingMs = Math.max(0, sinceMs + SYNC_BUDGET_MS - Date.now());
  const document = await vi.waitFor(
    async () => {
      const found = (await cloudCopy(collection)).get(id);
      expect(found, `${collection}/${id} in the cloud copy`).toBeDefined();
      return found as SyncedDocument;
    },
    { timeout: remainingMs, interval: 100 },
  );
  return { document, foundAtMs: Date.now() };
}

/** An epoch-ms time as chat.db stores it: Apple-epoch nanoseconds. */
function appleNanoseconds(epochMs: number): bigint {
  return BigInt(epochMs - APPLE_EPOCH_MS) * NS_PER_MS;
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
