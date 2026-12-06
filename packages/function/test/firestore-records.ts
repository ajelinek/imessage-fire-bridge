// The Firestore emulator's REST API as the Admin SDK would use it: the bridge's client records (`oauthClients`),
// outbox, single-use code markers and (F009) Mac-app pointer, and plain document writes, listings and deletes, (F008)
// the database's collection ids, and (F009, F010) a seeded cloud copy of chats and messages.
import { createHash } from 'node:crypto';
import { BRIDGE_DATABASE_ID, PROJECT_ID } from '../src/web-config.js';
import { jwtPayload } from './token-copies.js';

export type FirestoreFields = Record<string, unknown>;
/** A plain field value of a seeded document (a Date is a timestamp). */
export type Plain = string | number | boolean | null | Date | Plain[] | { [field: string]: Plain };
export type PlainFields = { [field: string]: Plain };
/** A Firestore REST document: its full resource name, field values and last update time. */
export type FirestoreDocument = { name: string; fields?: FirestoreFields; updateTime: string };

export const FIRESTORE_EMULATOR = { host: '127.0.0.1', port: 8080 };
const FIRESTORE_EMULATOR_API = `http://${FIRESTORE_EMULATOR.host}:${FIRESTORE_EMULATOR.port}/v1`;
const FIRESTORE_EMULATOR_DOCUMENTS = `${FIRESTORE_EMULATOR_API}/projects/${PROJECT_ID}/databases/${BRIDGE_DATABASE_ID}/documents`;
// The emulators' admin credential (bypasses security rules): sent as a bearer token to the REST API, and as the mock
// user token of a client Firestore (emulatorApp).
export const EMULATOR_OWNER_TOKEN = 'owner';
export const EMULATOR_OWNER_HEADERS = { authorization: `Bearer ${EMULATOR_OWNER_TOKEN}` };
// Documents asked for per page of a listing (the emulator may return fewer, with a token for the next page).
const RECORD_PAGE_SIZE = 1_000;
// The bridge's Admin-only pointer to the Mac app's record (F009).
const MAC_APP_POINTER_PATH = 'oauthMeta/macApp';
// The most writes one commit carries (Firestore's limit).
const MAX_COMMIT_WRITES = 500;

/** The bridge's `oauthClients` record for a client id (Firestore REST field values), or undefined if none. */
export function clientRecord(clientId: string): Promise<FirestoreFields | undefined> {
  return firestoreRecord(clientRecordPath(clientId));
}

/** Revokes a client at the bridge: deletes its `oauthClients` record, so the bridge no longer knows the client id. */
export function deleteClientRecord(clientId: string): Promise<void> {
  return deleteFirestoreDocument(`${FIRESTORE_EMULATOR_DOCUMENTS}/${clientRecordPath(clientId)}`);
}

/** Removes an outbox send request a test seeded, so later tests do not see it. */
export function deleteOutboxDocument(id: string): Promise<void> {
  return deleteFirestoreDocument(`${FIRESTORE_EMULATOR_DOCUMENTS}/outbox/${id}`);
}

/** Every `oauthClients` record, as the Firestore emulator lists it (name, fields and update time). */
export function clientRecords(): Promise<FirestoreDocument[]> {
  return collectionDocuments('oauthClients');
}

/** Every document in the bridge's outbox, as the Firestore emulator lists it (name, fields and update time). */
export function outboxDocuments(): Promise<FirestoreDocument[]> {
  return collectionDocuments('outbox');
}

/** Deletes every document in the bridge's outbox, as the Admin SDK would. */
export async function clearOutbox(): Promise<void> {
  await deleteDocuments(await outboxDocuments());
}

/**
 * Writes these fields (Firestore REST field values) into a document as the Admin SDK would, creating it if absent, and
 * removes the fields named in `removed`; its other fields are kept.
 */
export async function writeFirestoreDocument(path: string, fields: FirestoreFields, removed: string[] = []): Promise<void> {
  const mask = [...Object.keys(fields), ...removed].map((field) => `updateMask.fieldPaths=${encodeURIComponent(field)}`);
  const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${path}?${mask.join('&')}`, {
    method: 'PATCH',
    headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!response.ok) throw new Error(`firestore emulator write failed: ${response.status}`);
}

/**
 * Writes these fields (Firestore REST field values) into a client's `oauthClients` record as the Admin SDK would, and
 * removes the fields named in `removed`; its other fields are kept.
 */
export function writeClientRecord(clientId: string, fields: FirestoreFields, removed: string[] = []): Promise<void> {
  return writeFirestoreDocument(clientRecordPath(clientId), fields, removed);
}

/** Deletes every `oauthClients` record, approved or waiting, so a test starts with no connected apps. */
export async function clearClientRecords(): Promise<void> {
  await deleteDocuments(await clientRecords());
}

/** Deletes every self-registration still waiting for its first sign-in (expireAt in the future). */
export async function deletePendingRegistrations(): Promise<void> {
  const now = Date.now();
  await deleteDocuments((await clientRecords()).filter((record) => (timestampMillis(record.fields, 'expireAt') ?? 0) > now));
}

/** The bridge's pointer to the Mac app's record (F009, oauthMeta/macApp; Firestore REST field values), or undefined if none. */
export function macAppPointer(): Promise<FirestoreFields | undefined> {
  return firestoreRecord(MAC_APP_POINTER_PATH);
}

/** Deletes the Mac-app pointer, as before the first Mac-app sign-in (Firestore deletes a missing document without error). */
export function deleteMacAppPointer(): Promise<void> {
  return deleteFirestoreDocument(`${FIRESTORE_EMULATOR_DOCUMENTS}/${MAC_APP_POINTER_PATH}`);
}

/** The bridge's single-use marker for an authorization code (Firestore REST field values), or undefined if none. */
export function codeMarker(code: string): Promise<FirestoreFields | undefined> {
  return firestoreRecord(`oauthCodes/${jwtPayload(code)['jti']}`);
}

/** A Firestore REST timestamp field as epoch milliseconds, or undefined if the field is absent. */
export function timestampMillis(fields: FirestoreFields | undefined, name: string): number | undefined {
  const value = (fields?.[name] as { timestampValue?: string } | undefined)?.timestampValue;
  return value === undefined ? undefined : Date.parse(value);
}

/** A Firestore REST timestamp value for this time. */
export function timestamp(epochMs: number): { timestampValue: string } {
  return { timestampValue: new Date(epochMs).toISOString() };
}

/** The id of a client's `oauthClients` record, as apps.list names it: its client id's SHA-256, so CIMD URLs work as document ids. */
export function clientRecordId(clientId: string): string {
  return createHash('sha256').update(clientId).digest('hex');
}

function clientRecordPath(clientId: string): string {
  return `oauthClients/${clientRecordId(clientId)}`;
}

/** The id of every top-level collection in the bridge's database (F008 TS009: every collection is searched). */
export async function collectionIds(): Promise<string[]> {
  const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}:listCollectionIds`, {
    method: 'POST',
    headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({ pageSize: RECORD_PAGE_SIZE }),
  });
  if (!response.ok) throw new Error(`firestore emulator listCollectionIds failed: ${response.status}`);
  return ((await response.json()) as { collectionIds?: string[] }).collectionIds ?? [];
}

/**
 * Every document in this bridge collection, as the Firestore emulator lists it (name, fields and update time), page by
 * page.
 */
export async function collectionDocuments(collection: string): Promise<FirestoreDocument[]> {
  const documents: FirestoreDocument[] = [];
  let pageToken: string | undefined;
  do {
    const query = new URLSearchParams({ pageSize: String(RECORD_PAGE_SIZE), ...(pageToken && { pageToken }) });
    const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${collection}?${query}`, { headers: EMULATOR_OWNER_HEADERS });
    if (!response.ok) throw new Error(`firestore emulator list failed: ${response.status}`);
    const page = (await response.json()) as { documents?: FirestoreDocument[]; nextPageToken?: string };
    documents.push(...(page.documents ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return documents;
}

/**
 * Deletes these documents as the Admin SDK would: by name in commits of at most MAX_COMMIT_WRITES, since the emulator
 * finds no document at a URL whose id is near Firestore's 1,500-byte limit once percent-encoded (F007 TS010).
 */
export async function deleteDocuments(documents: FirestoreDocument[]): Promise<void> {
  for (let start = 0; start < documents.length; start += MAX_COMMIT_WRITES) {
    const writes = documents.slice(start, start + MAX_COMMIT_WRITES).map(({ name }) => ({ delete: name }));
    const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}:commit`, { method: 'POST', headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ writes }) });
    if (!response.ok) throw new Error(`firestore emulator delete failed: ${response.status}`);
  }
}

/**
 * Seeds the cloud copy as the sync stores it: each chat (by chatGuid) with its participants' handles, and each message
 * (by messageGuid) with the fields a stored message always has, which its own fields override.
 */
export async function seedCloudCopy(chats: Record<string, PlainFields>, messages: Record<string, PlainFields>): Promise<void> {
  for (const [chatGuid, chat] of Object.entries(chats)) {
    const participantHandles = (chat['participants'] as { handle: string }[]).map(({ handle }) => handle);
    await writeFirestoreDocument(`chats/${encodeURIComponent(chatGuid)}`, restFields({ ...chat, participantHandles }));
  }
  for (const [messageGuid, message] of Object.entries(messages)) {
    const stored = { service: 'iMessage', isOtp: false, editedAt: null, retractedAt: null, replyToGuid: null, error: 0, ...message };
    await writeFirestoreDocument(`messages/${encodeURIComponent(messageGuid)}`, restFields(stored));
  }
}

/** The bridge's system/<id> document (F011 settings, F018 trustedUsers), as the emulator lists it; undefined when absent. */
export async function systemDocument(id: string): Promise<FirestoreDocument | undefined> {
  return (await collectionDocuments('system')).find(({ name }) => name.endsWith(`/system/${id}`));
}

/** Writes these plain fields into a document as the Admin SDK would (F018: a trusted list written directly). */
export function writePlainDocument(path: string, fields: PlainFields): Promise<void> {
  return writeFirestoreDocument(path, restFields(fields));
}

/** Deletes every message, then every chat, in the cloud copy. */
export async function clearCloudCopy(): Promise<void> {
  await deleteDocuments([...(await collectionDocuments('messages')), ...(await collectionDocuments('chats'))]);
}

/** Deletes what a send test leaves behind: the outbox, the cloud copy and every system document. */
export async function clearSendState(): Promise<void> {
  await clearOutbox();
  await clearCloudCopy();
  await deleteDocuments(await collectionDocuments('system'));
}

/**
 * Makes system/settings' data these send settings (and only these), which a text queued from then on copies (F012,
 * F013): its limits and backoff. Null removes the data, so texts queue with the defaults again.
 */
export function writeSendSettings(settings: Record<string, number> | null): Promise<void> {
  if (settings === null) return writeFirestoreDocument('system/settings', {}, ['data']);
  return writeFirestoreDocument('system/settings', { data: restValue(settings) });
}

/** These plain fields as Firestore REST field values (for writeFirestoreDocument). */
export function restFields(fields: PlainFields): FirestoreFields {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, restValue(value)]));
}

function restValue(value: Plain): unknown {
  if (value === null) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(restValue) } };
  if (typeof value === 'object') return { mapValue: { fields: restFields(value) } };
  if (typeof value === 'number') return { integerValue: String(value) };
  return typeof value === 'string' ? { stringValue: value } : { booleanValue: value };
}

async function deleteFirestoreDocument(url: string): Promise<void> {
  const response = await fetch(url, { method: 'DELETE', headers: EMULATOR_OWNER_HEADERS });
  if (!response.ok) throw new Error(`firestore emulator delete failed: ${response.status}`);
}

async function firestoreRecord(path: string): Promise<FirestoreFields | undefined> {
  const response = await fetch(`${FIRESTORE_EMULATOR_DOCUMENTS}/${path}`, { headers: EMULATOR_OWNER_HEADERS });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`firestore emulator read failed: ${response.status}`);
  return ((await response.json()) as { fields?: FirestoreFields }).fields ?? {};
}
