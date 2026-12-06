// How the bridge stores one sync.pushMessages call (router.ts) in the cloud copy: one read of the messages it touches
// and of its chats, then one batched write (all or nothing), at most one write per document. F005 creates messages and
// merges chats; F006 merges updates (edits, unsends and receipts) and tapbacks' reactions into messages already stored,
// or into the create of a message the same call stores; a chat merge keeps the later lastMessageAt (F007), so a
// replayed history never moves it back. Also a rebuild's wipe (F007): one call's batched delete of messages, then chats,
// which (F011) also increments system/settings' syncEpoch, so agents' messages_since cursors go stale.
// F008: a message's stored text is its body with its attachments' captions (api-contract.ts's textWithCaptions), at
// create and on an edit (from its stored attachments, so an edit keeps them), and its attachments are stored only when
// it has any. F012: once that write is committed, each sent send request (outbox, D03) whose message the call creates or
// gives a delivered time is marked delivered, or failed when that message has a send error (sentOutcome, which
// outbox-store.ts also applies when it records a send whose message is stored already), each in its own transaction
// that reads the request and its message again, so a send recorded while the call was written settles either way.
// Nothing here logs.
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { textWithCaptions } from './api-contract.js';
import { db } from './firebase.js';
import type { PushMessagesInput, SyncedChat, SyncedMessage, SyncedReaction, SyncedUpdate } from './router.js';

/**
 * What a call stored: messages created, stored messages changed by an update, stored messages whose reactions
 * changed, and updates and reactions whose message isn't stored.
 */
export type Stored = { stored: number; updated: number; reacted: number; dropped: number };
/** What one wipe call deleted from each collection, and whether both are empty now. */
export type Wiped = { messages: number; chats: number; done: boolean };
/** A document's fields, by name. */
type Fields = Record<string, unknown>;
/** A reactions entry as the messages document stores it (read back by message-reads.ts). */
export type StoredReaction = { from: string; type: string; emoji?: string; at: Timestamp };
/** The call's messages as read (by Messages ID), those it creates, and the fields it changes on stored ones. */
type Messages = { existing: Map<string, DocumentSnapshot>; created: Map<string, MessageDocument>; changes: Map<string, Fields> };

// The schema version of the messages and chats documents (D03).
const SCHEMA_VERSION = 1;
// A wipe call deletes at most this many documents, in one batched write.
const WIPE_BATCH_SIZE = 400;
// The most values one Firestore "in" filter takes.
const IN_FILTER_LIMIT = 30;

/**
 * Stores the call: each message not yet stored is created, so a replay writes nothing and keeps its updatedAt; each
 * update of a stored message writes only the fields whose value differs (merged, so fields it doesn't own stay), and an
 * update of a message created in the same call is folded into its create; each message's reactions take the call's
 * reactions on it (folded into its create when the call stores it; a taken-back tapback removes only its sender's entry
 * of its type and emoji); a stored message any of these change gets a new updatedAt in its one write, and one nothing
 * changes isn't written; an update or reaction of a message not stored is dropped (never created); each chat is merged
 * with only the fields F005 owns, keeping its stored lastMessageAt when that is later, and is not rewritten for an
 * update or a reaction; after the write, each sent request whose message it creates or gives a delivered time is
 * settled (sentOutcome), read only when there is such a message.
 */
export async function storeMessages({ messages, updates = [], reactions = [], chats, namesUnknown = false }: PushMessagesInput): Promise<Stored> {
  const latest = new Map(updates.map((pushed) => [pushed.messageGuid, pushed]));
  const ids = [...new Set([...messages, ...latest.values(), ...reactions].map(({ messageGuid }) => messageGuid))];
  const chatRefs = chats.map(({ chatGuid }) => db.collection('chats').doc(chatGuid));
  const read = await db.getAll(...ids.map((id) => db.collection('messages').doc(id)), ...chatRefs);
  const existing = new Map(read.slice(0, ids.length).map((snapshot) => [snapshot.id, snapshot]));
  const storedChats = read.slice(ids.length);
  const created = newDocuments(messages, existing);
  const messagesRead: Messages = { existing, created, changes: new Map<string, Fields>() };
  const counts = { updated: 0, reacted: 0, dropped: 0 };
  applyUpdates([...latest.values()], messagesRead, counts);
  applyReactions(reactions, messagesRead, counts);
  const batch = db.batch();
  for (const [id, document] of created) batch.create(db.collection('messages').doc(id), document);
  for (const [id, fields] of messagesRead.changes) batch.update(db.collection('messages').doc(id), { ...fields, updatedAt: FieldValue.serverTimestamp() });
  chats.forEach((pushed, index) => {
    const stored = storedChats[index];
    const named = namesUnknown ? withStoredNames(pushed, stored) : pushed;
    batch.set(db.collection('chats').doc(pushed.chatGuid), chatDocument(withLaterLastMessage(named, stored)), { merge: true });
  });
  await batch.commit();
  await settleSentRequests(settlingMessages(messagesRead));
  return { stored: created.size, ...counts };
}

/**
 * What a stored message means for the send request it was sent as: delivered at its delivered time, failed on a send
 * error (chat.db's error is not 0), else nothing yet; nothing for a message not the owner's.
 */
export function sentOutcome({ isFromMe, deliveredAt, error }: Fields): Fields | undefined {
  if (isFromMe !== true) return undefined;
  if (deliveredAt instanceof Timestamp) return { status: 'delivered', deliveredAt };
  return typeof error === 'number' && error !== 0 ? { status: 'failed', reason: 'send_error' } : undefined;
}

/** system/settings (D03), whose data.syncEpoch every wipe call increments (read by message-reads.ts). */
export function settingsDocument(): DocumentReference {
  return db.collection('system').doc('settings');
}

/**
 * Deletes up to WIPE_BATCH_SIZE documents of the cloud copy in one batched write: messages first, and only once none is
 * left, chats. The two collections are named here, never by the caller, and nothing else is read or deleted. The same
 * write increments system/settings' data.syncEpoch (from 0 when not stored; its other fields kept), on every call, even
 * one that deletes nothing: any change of the epoch makes the cursors taken before it stale. Done once neither holds a
 * document after this call, so a call repeated or replayed only deletes what is left.
 */
export async function wipeCloudCopy(): Promise<Wiped> {
  const messages = await someKeys('messages');
  const chats = messages.length > 0 ? [] : await someKeys('chats');
  const batch = db.batch();
  for (const ref of [...messages, ...chats]) batch.delete(ref);
  batch.set(settingsDocument(), { data: { syncEpoch: FieldValue.increment(1) }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  await batch.commit();
  return { messages: messages.length, chats: chats.length, done: messages.length === 0 && chats.length < WIPE_BATCH_SIZE };
}

// Each message the call creates, or gives a delivered time, that would settle the send request it was sent as.
function settlingMessages({ existing, created, changes }: Messages): string[] {
  const delivered = [...changes].filter(([, fields]) => fields['deliveredAt'] !== undefined);
  const states: [string, Fields][] = [...created, ...delivered.map(([id, fields]): [string, Fields] => [id, { ...existing.get(id)?.data(), ...fields }])];
  return states.filter(([, state]) => sentOutcome(state) !== undefined).map(([id]) => id);
}

// Settles each sent request sent as one of these messages, found IN_FILTER_LIMIT messages at a time (no read when there
// are none). Runs after the call's write, so a request recorded sent before this query is found here, and one recorded
// after it read the message as written.
async function settleSentRequests(ids: string[]): Promise<void> {
  const chunks = Array.from({ length: Math.ceil(ids.length / IN_FILTER_LIMIT) }, (_, index) => ids.slice(index * IN_FILTER_LIMIT, (index + 1) * IN_FILTER_LIMIT));
  const sent = db.collection('outbox').where('status', '==', 'sent');
  const reads = await Promise.all(chunks.map((chunk) => sent.where('sentMessageGuid', 'in', chunk).get()));
  await Promise.all(reads.flatMap(({ docs }) => docs).map(({ ref }) => settleSentRequest(ref)));
}

// In one transaction: a request still sent takes its stored message's outcome (sentOutcome), if it has one yet.
async function settleSentRequest(ref: DocumentReference): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const request = await transaction.get(ref);
    const messageGuid: unknown = request.get('sentMessageGuid');
    if (request.get('status') !== 'sent' || typeof messageGuid !== 'string') return;
    const outcome = sentOutcome((await transaction.get(db.collection('messages').doc(messageGuid))).data() ?? {});
    if (outcome !== undefined) transaction.update(ref, { ...outcome, updatedAt: FieldValue.serverTimestamp() });
  });
}

// Up to WIPE_BATCH_SIZE documents of this collection, found by a key-only query (no index).
async function someKeys(collection: 'messages' | 'chats'): Promise<DocumentReference[]> {
  const { docs } = await db.collection(collection).select().limit(WIPE_BATCH_SIZE).get();
  return docs.map(({ ref }) => ref);
}

// The document of each message not stored yet, by Messages ID (the first, for one pushed twice).
function newDocuments(messages: SyncedMessage[], existing: Map<string, DocumentSnapshot>): Map<string, MessageDocument> {
  const created = new Map<string, MessageDocument>();
  for (const pushed of messages) {
    if (existing.get(pushed.messageGuid)?.exists || created.has(pushed.messageGuid)) continue;
    created.set(pushed.messageGuid, messageDocument(pushed));
  }
  return created;
}

// Each update folded into its message's new document, or its changed fields set for its stored message, or dropped
// when neither is there.
function applyUpdates(updates: SyncedUpdate[], { existing, created, changes }: Messages, counts: Omit<Stored, 'stored'>): void {
  for (const pushed of updates) {
    const outcome = applyUpdate(pushed, existing.get(pushed.messageGuid), created.get(pushed.messageGuid), changes);
    if (outcome !== undefined) counts[outcome] += 1;
  }
}

// Whether this update changed its stored message or was dropped; neither when it was folded into a create or changed
// nothing.
function applyUpdate(
  pushed: SyncedUpdate,
  stored: DocumentSnapshot | undefined,
  creating: MessageDocument | undefined,
  changes: Map<string, Fields>,
): 'updated' | 'dropped' | undefined {
  if (creating !== undefined) {
    Object.assign(creating, updateFields(pushed, creating));
    return undefined;
  }
  if (stored === undefined || !stored.exists) return 'dropped';
  const current = stored.data() ?? {};
  return changeFields(changes, stored.id, changedFields(updateFields(pushed, current), current)) ? 'updated' : undefined;
}

// Each message's reactions with the call's reactions on it folded in: into its create when the call stores it (none
// set when none are left), else set for the stored message when they differ from its stored ones; a reaction on a
// message neither stored nor created is dropped.
function applyReactions(reactions: SyncedReaction[], { existing, created, changes }: Messages, counts: Omit<Stored, 'stored'>): void {
  for (const [id, added] of byMessage(reactions)) {
    const creating = created.get(id);
    if (creating !== undefined) {
      const folded = added.reduce(withReaction, []);
      if (folded.length > 0) creating.reactions = folded;
      continue;
    }
    const stored = existing.get(id);
    if (stored === undefined || !stored.exists) {
      counts.dropped += added.length;
      continue;
    }
    const current = (stored.get('reactions') as StoredReaction[] | undefined) ?? [];
    const folded = added.reduce(withReaction, current);
    if (changeFields(changes, id, sameReactions(folded, current) ? {} : { reactions: folded })) counts.reacted += 1;
  }
}

// The reactions, in order, grouped by the message they are on.
function byMessage(reactions: SyncedReaction[]): Map<string, SyncedReaction[]> {
  const grouped = new Map<string, SyncedReaction[]>();
  for (const reaction of reactions) grouped.set(reaction.messageGuid, [...(grouped.get(reaction.messageGuid) ?? []), reaction]);
  return grouped;
}

// One reaction per sender: an added one takes the place of its sender's entry, or else follows the others; a taken-back
// one removes its sender's entry only when that is of its type and emoji, and else changes nothing.
function withReaction(reactions: StoredReaction[], { from, type, emoji, at, removed }: SyncedReaction): StoredReaction[] {
  const index = reactions.findIndex((stored) => stored.from === from);
  if (removed) {
    const stored = reactions[index];
    return stored?.type === type && stored.emoji === emoji ? reactions.toSpliced(index, 1) : reactions;
  }
  const entry = { from, type, ...(emoji === undefined ? {} : { emoji }), at: Timestamp.fromMillis(at) };
  return index === -1 ? [...reactions, entry] : reactions.with(index, entry);
}

// Whether two reactions arrays hold the same entries in the same order (times to the millisecond).
function sameReactions(folded: StoredReaction[], stored: StoredReaction[]): boolean {
  return folded.length === stored.length && folded.every((entry, index) => sameFields(entry, stored[index] ?? {}));
}

// Whether two maps hold the same fields with the same values.
function sameFields(pushed: Fields, stored: Fields): boolean {
  return [...new Set([...Object.keys(pushed), ...Object.keys(stored)])].every((field) => sameValue(pushed[field], stored[field]));
}

// Adds these fields to the message's one write; whether there were any.
function changeFields(changes: Map<string, Fields>, id: string, fields: Fields): boolean {
  if (Object.keys(fields).length === 0) return false;
  changes.set(id, { ...changes.get(id), ...fields });
  return true;
}

// The fields whose value differs from the stored message's. A field the update doesn't carry is left as stored.
function changedFields(fields: Fields, current: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([field, value]) => !sameValue(value, current[field])));
}

// The fields an update sets on its message as it stands (only those it carries), as the messages document stores them:
// an edit's text (not an unsend's null) with the captions of the message's attachments (F008), and for a captioned
// message flagged isOtp, isOtp kept true (the Mac judges an edit over its body alone; false positives are accepted).
function updateFields({ text, isOtp, editedAt, retractedAt, deliveredAt, readAt }: SyncedUpdate, current: Fields): Fields {
  const captions = retractedAt === undefined ? captionsOf(current['attachments']) : [];
  const flagged = (captions.length > 0 && current['isOtp'] === true) || isOtp;
  const stored = text === undefined ? text : textWithCaptions(text, captions);
  const fields = { text: stored, isOtp: flagged, editedAt: timestamp(editedAt), retractedAt: timestamp(retractedAt), deliveredAt: timestamp(deliveredAt), readAt: timestamp(readAt) };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

// The captions a message's attachments field holds, as stored (any entry with no caption string holds none).
function captionsOf(attachments: unknown): { caption: string }[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment: { caption?: unknown } | null) => (typeof attachment?.caption === 'string' ? [{ caption: attachment.caption }] : []));
}

// Times compare to the millisecond; a field not stored yet compares as null.
function sameValue(pushed: unknown, stored: unknown): boolean {
  if (pushed instanceof Timestamp && stored instanceof Timestamp) return pushed.toMillis() === stored.toMillis();
  return pushed === (stored ?? null);
}

// A new message's document, with the reactions the same call puts on it (none unless it does).
type MessageDocument = ReturnType<typeof messageDocument> & { reactions?: StoredReaction[] };

function messageDocument({ messageGuid: _id, sentAt, deliveredAt, readAt, editedAt = null, retractedAt = null, replyToGuid = null, text, attachments = [], ...fields }: SyncedMessage) {
  return {
    ...fields,
    text: textWithCaptions(text, attachments),
    ...(attachments.length > 0 ? { attachments } : {}),
    replyToGuid,
    sentAt: timestamp(sentAt),
    deliveredAt: timestamp(deliveredAt),
    readAt: timestamp(readAt),
    editedAt: timestamp(editedAt),
    retractedAt: timestamp(retractedAt),
    updatedAt: FieldValue.serverTimestamp(),
    schemaVersion: SCHEMA_VERSION,
  };
}

// While the Mac can't read its Contacts, a chat already stored keeps the names stored for it: each participant's stored
// name (null for a handle not stored yet) and a one-to-one chat's displayName (a group's comes from chat.db).
function withStoredNames(pushed: SyncedChat, stored: DocumentSnapshot | undefined): SyncedChat {
  if (stored === undefined || !stored.exists) return pushed;
  const { participants = [], displayName = null } = stored.data() as Partial<Pick<SyncedChat, 'participants' | 'displayName'>>;
  const names = new Map(participants.map(({ handle, name }) => [handle, name]));
  return {
    ...pushed,
    displayName: pushed.isGroup ? pushed.displayName : displayName,
    participants: pushed.participants.map(({ handle }) => ({ handle, name: names.get(handle) ?? null })),
  };
}

// A chat already stored with a later lastMessageAt keeps it (F007: a history replay never moves it back).
function withLaterLastMessage(pushed: SyncedChat, stored: DocumentSnapshot | undefined): SyncedChat {
  const storedAt = (stored?.get('lastMessageAt') as Timestamp | null | undefined)?.toMillis() ?? null;
  return storedAt !== null && (pushed.lastMessageAt === null || storedAt > pushed.lastMessageAt) ? { ...pushed, lastMessageAt: storedAt } : pushed;
}

function chatDocument({ chatGuid: _id, lastMessageAt, ...fields }: SyncedChat) {
  return { ...fields, lastMessageAt: timestamp(lastMessageAt), syncedAt: FieldValue.serverTimestamp(), schemaVersion: SCHEMA_VERSION };
}

// An epoch-ms time as a Timestamp; the empty value (null, or undefined for a field an update doesn't carry) stays as
// is.
function timestamp<Empty extends null | undefined = never>(epochMs: number | Empty): Timestamp | Empty {
  return epochMs === null || epochMs === undefined ? epochMs : Timestamp.fromMillis(epochMs);
}
