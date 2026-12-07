// Writes to the cloud copy: each sync push is one read then one all-or-nothing batch, at most one write per document,
// so a replay changes nothing. Also the reset wipe, and settling sent outbox requests once their message syncs.
// Nothing here logs.
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { textWithCaptions } from './api-contract.js';
import { db } from './firebase.js';
import type { PushMessagesInput, SyncedChat, SyncedMessage, SyncedReaction, SyncedUpdate } from './router.js';

/** dropped counts updates and reactions whose message isn't stored. */
export type Stored = { stored: number; updated: number; reacted: number; dropped: number };
/** done when both collections are empty now. */
export type Wiped = { messages: number; chats: number; done: boolean };
type Fields = Record<string, unknown>;
/** Read back by message-reads.ts. */
export type StoredReaction = { from: string; type: string; emoji?: string; at: Timestamp };
/** The call's messages as read, those it creates, and the fields it changes on stored ones. */
type Messages = { existing: Map<string, DocumentSnapshot>; created: Map<string, MessageDocument>; changes: Map<string, Fields> };

const SCHEMA_VERSION = 1;
const WIPE_BATCH_SIZE = 400;
// Firestore's limit on values in one "in" filter.
const IN_FILTER_LIMIT = 30;

/**
 * Only writes what differs: updates and reactions for a message created in the same call fold into its create, and one
 * for an unstored message is dropped, never created. A chat keeps its stored lastMessageAt when later, so a replay
 * never moves it back. Sent requests are settled after the write commits.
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

/** The send request's outcome from its synced message: delivered, failed on a chat.db error, or nothing yet. */
export function sentOutcome({ isFromMe, deliveredAt, error }: Fields): Fields | undefined {
  if (isFromMe !== true) return undefined;
  if (deliveredAt instanceof Timestamp) return { status: 'delivered', deliveredAt };
  return typeof error === 'number' && error !== 0 ? { status: 'failed', reason: 'send_error' } : undefined;
}

/** system/settings, whose data.syncEpoch every wipe call increments. */
export function settingsDocument(): DocumentReference {
  return db.collection('system').doc('settings');
}

/**
 * Deletes one batch of messages, then chats once messages are empty; the collections are named here, never by the caller.
 * Every call bumps syncEpoch, even one that deletes nothing, so earlier messages_since cursors go stale.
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

// Messages the call creates or gives a delivered time that would settle a send request.
function settlingMessages({ existing, created, changes }: Messages): string[] {
  const delivered = [...changes].filter(([, fields]) => fields['deliveredAt'] !== undefined);
  const states: [string, Fields][] = [...created, ...delivered.map(([id, fields]): [string, Fields] => [id, { ...existing.get(id)?.data(), ...fields }])];
  return states.filter(([, state]) => sentOutcome(state) !== undefined).map(([id]) => id);
}

// Runs after the call's write, so a request recorded sent before this query is found here, and one recorded after it
// reads the message as written: either way it settles.
async function settleSentRequests(ids: string[]): Promise<void> {
  const chunks = Array.from({ length: Math.ceil(ids.length / IN_FILTER_LIMIT) }, (_, index) => ids.slice(index * IN_FILTER_LIMIT, (index + 1) * IN_FILTER_LIMIT));
  const sent = db.collection('outbox').where('status', '==', 'sent');
  const reads = await Promise.all(chunks.map((chunk) => sent.where('sentMessageGuid', 'in', chunk).get()));
  await Promise.all(reads.flatMap(({ docs }) => docs).map(({ ref }) => settleSentRequest(ref)));
}

// Re-reads both in a transaction: only a request still sent takes its message's outcome.
async function settleSentRequest(ref: DocumentReference): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const request = await transaction.get(ref);
    const messageGuid: unknown = request.get('sentMessageGuid');
    if (request.get('status') !== 'sent' || typeof messageGuid !== 'string') return;
    const outcome = sentOutcome((await transaction.get(db.collection('messages').doc(messageGuid))).data() ?? {});
    if (outcome !== undefined) transaction.update(ref, { ...outcome, updatedAt: FieldValue.serverTimestamp() });
  });
}

// A key-only query (no index).
async function someKeys(collection: 'messages' | 'chats'): Promise<DocumentReference[]> {
  const { docs } = await db.collection(collection).select().limit(WIPE_BATCH_SIZE).get();
  return docs.map(({ ref }) => ref);
}

// The first wins for a message pushed twice.
function newDocuments(messages: SyncedMessage[], existing: Map<string, DocumentSnapshot>): Map<string, MessageDocument> {
  const created = new Map<string, MessageDocument>();
  for (const pushed of messages) {
    if (existing.get(pushed.messageGuid)?.exists || created.has(pushed.messageGuid)) continue;
    created.set(pushed.messageGuid, messageDocument(pushed));
  }
  return created;
}

function applyUpdates(updates: SyncedUpdate[], { existing, created, changes }: Messages, counts: Omit<Stored, 'stored'>): void {
  for (const pushed of updates) {
    const outcome = applyUpdate(pushed, existing.get(pushed.messageGuid), created.get(pushed.messageGuid), changes);
    if (outcome !== undefined) counts[outcome] += 1;
  }
}

// undefined when folded into a create or nothing changed.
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

function byMessage(reactions: SyncedReaction[]): Map<string, SyncedReaction[]> {
  const grouped = new Map<string, SyncedReaction[]>();
  for (const reaction of reactions) grouped.set(reaction.messageGuid, [...(grouped.get(reaction.messageGuid) ?? []), reaction]);
  return grouped;
}

// One reaction per sender. A taken-back tapback removes its sender's entry only when its type and emoji match.
function withReaction(reactions: StoredReaction[], { from, type, emoji, at, removed }: SyncedReaction): StoredReaction[] {
  const index = reactions.findIndex((stored) => stored.from === from);
  if (removed) {
    const stored = reactions[index];
    return stored?.type === type && stored.emoji === emoji ? reactions.toSpliced(index, 1) : reactions;
  }
  const entry = { from, type, ...(emoji === undefined ? {} : { emoji }), at: Timestamp.fromMillis(at) };
  return index === -1 ? [...reactions, entry] : reactions.with(index, entry);
}

function sameReactions(folded: StoredReaction[], stored: StoredReaction[]): boolean {
  return folded.length === stored.length && folded.every((entry, index) => sameFields(entry, stored[index] ?? {}));
}

function sameFields(pushed: Fields, stored: Fields): boolean {
  return [...new Set([...Object.keys(pushed), ...Object.keys(stored)])].every((field) => sameValue(pushed[field], stored[field]));
}

// Merges into the message's one write; false when there are no fields.
function changeFields(changes: Map<string, Fields>, id: string, fields: Fields): boolean {
  if (Object.keys(fields).length === 0) return false;
  changes.set(id, { ...changes.get(id), ...fields });
  return true;
}

function changedFields(fields: Fields, current: Fields): Fields {
  return Object.fromEntries(Object.entries(fields).filter(([field, value]) => !sameValue(value, current[field])));
}

// An edit's text keeps the stored attachments' captions. A captioned message flagged isOtp stays flagged, since the Mac
// judges an edit over its body alone (false positives are accepted).
function updateFields({ text, isOtp, editedAt, retractedAt, deliveredAt, readAt }: SyncedUpdate, current: Fields): Fields {
  const captions = retractedAt === undefined ? captionsOf(current['attachments']) : [];
  const flagged = (captions.length > 0 && current['isOtp'] === true) || isOtp;
  const stored = text === undefined ? text : textWithCaptions(text, captions);
  const fields = { text: stored, isOtp: flagged, editedAt: timestamp(editedAt), retractedAt: timestamp(retractedAt), deliveredAt: timestamp(deliveredAt), readAt: timestamp(readAt) };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function captionsOf(attachments: unknown): { caption: string }[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment: { caption?: unknown } | null) => (typeof attachment?.caption === 'string' ? [{ caption: attachment.caption }] : []));
}

// Times compare to the millisecond; a field not stored yet compares as null.
function sameValue(pushed: unknown, stored: unknown): boolean {
  if (pushed instanceof Timestamp && stored instanceof Timestamp) return pushed.toMillis() === stored.toMillis();
  return pushed === (stored ?? null);
}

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

// While the Mac can't read Contacts, a stored chat keeps its stored names (a group's displayName still comes from chat.db).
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

// A history replay never moves lastMessageAt back.
function withLaterLastMessage(pushed: SyncedChat, stored: DocumentSnapshot | undefined): SyncedChat {
  const storedAt = (stored?.get('lastMessageAt') as Timestamp | null | undefined)?.toMillis() ?? null;
  return storedAt !== null && (pushed.lastMessageAt === null || storedAt > pushed.lastMessageAt) ? { ...pushed, lastMessageAt: storedAt } : pushed;
}

function chatDocument({ chatGuid: _id, lastMessageAt, ...fields }: SyncedChat) {
  return { ...fields, lastMessageAt: timestamp(lastMessageAt), syncedAt: FieldValue.serverTimestamp(), schemaVersion: SCHEMA_VERSION };
}

// null or undefined (a field an update doesn't carry) passes through unchanged.
function timestamp<Empty extends null | undefined = never>(epochMs: number | Empty): Timestamp | Empty {
  return epochMs === null || epochMs === undefined ? epochMs : Timestamp.fromMillis(epochMs);
}
