// The bridge's one tRPC router (D04), mounted at /trpc behind the Mac app's bearer check and the API-version check
// (index.ts). Procedures get the verified token's { uid, clientId } as context and take zod-checked input. Error
// answers never echo input: the formatter keeps only the error's code. F005 adds sync.pushMessages: the Mac's new
// chat.db rows, already decoded and named on the Mac (the bridge recomputes nothing), stored in one batched write; F006
// adds updates to messages already stored (an edit's text, isOtp and editedAt; an unsend's text, isOtp and
// retractedAt), merged into them in the same write.
import { initTRPC } from '@trpc/server';
import { FieldValue, Timestamp, type DocumentSnapshot, type WriteBatch } from 'firebase-admin/firestore';
import { z } from 'zod';
import { MAX_MESSAGES_PER_CALL, MAX_TEXT_LENGTH } from './api-contract.js';
import { db } from './firebase.js';

/** Who made the call: the verified access token's owner UID and OAuth client. */
export type Context = { uid: string; clientId: string };
export type PushMessagesInput = z.infer<typeof pushMessagesInput>;
export type SyncedMessage = PushMessagesInput['messages'][number];
export type SyncedChat = PushMessagesInput['chats'][number];
export type SyncedUpdate = NonNullable<PushMessagesInput['updates']>[number];
/** What a call stored: messages created, stored messages changed by an update, and updates whose message isn't stored. */
type Stored = { stored: number; updated: number; dropped: number };

// Far above any group chat's member count.
const MAX_PARTICIPANTS = 200;
// The schema version of the messages and chats documents (D03).
const SCHEMA_VERSION = 1;
// Firestore document ids: never a path separator.
const documentId = z
  .string()
  .min(1)
  .max(1_500)
  .refine((id) => !id.includes('/'));
const handle = z.string().min(1).max(320);
const name = z.string().max(1_000).nullable();
const service = z.enum(['iMessage', 'SMS', 'MMS', 'RCS']);
// Times are epoch milliseconds; null when chat.db has none.
const time = z.number().int().nonnegative();
const epochMs = time.nullable();
const text = z.string().max(MAX_TEXT_LENGTH).nullable();
const message = z.object({
  messageGuid: documentId,
  chatGuid: documentId,
  rowid: z.number().int().positive(),
  isFromMe: z.boolean(),
  senderHandle: handle.nullable(),
  senderName: name,
  service,
  text,
  isOtp: z.boolean(),
  sentAt: epochMs,
  deliveredAt: epochMs,
  readAt: epochMs,
  editedAt: epochMs.optional(),
  retractedAt: time.optional(),
  error: z.number().int(),
});
const chat = z.object({
  chatGuid: documentId,
  service,
  isGroup: z.boolean(),
  displayName: name,
  participants: z.array(z.object({ handle, name })).max(MAX_PARTICIPANTS),
  participantHandles: z.array(handle).max(MAX_PARTICIPANTS),
  lastMessageAt: epochMs,
});
// A stored message's current state, as the Mac read it after the message changed (F006): at least one of its fields
// (an unsend carries no editedAt, and nothing clears a stored editedAt or retractedAt).
const update = z
  .object({ messageGuid: documentId, text: text.optional(), isOtp: z.boolean().optional(), editedAt: time.optional(), retractedAt: time.optional() })
  .refine(({ messageGuid: _id, ...fields }) => Object.values(fields).some((value) => value !== undefined));
// A call carries at least one item, and at most MAX_MESSAGES_PER_CALL of every kind together.
const pushMessagesInput = z
  .object({
    messages: z.array(message).max(MAX_MESSAGES_PER_CALL).default([]),
    updates: z.array(update).max(MAX_MESSAGES_PER_CALL).optional(),
    chats: z.array(chat).max(MAX_MESSAGES_PER_CALL),
    // True when the Mac couldn't read its Contacts for this call, so its null names are unknown (absent: false).
    namesUnknown: z.boolean().optional(),
  })
  .refine(({ messages, updates = [] }) => {
    const items = messages.length + updates.length;
    return items > 0 && items <= MAX_MESSAGES_PER_CALL;
  });

const t = initTRPC.context<Context>().create({
  // Only the code leaves the bridge: a zod issue or a Firestore error can quote the input (text, handles, GUIDs).
  errorFormatter: ({ shape }) => ({ code: shape.code, message: shape.data.code, data: { code: shape.data.code, httpStatus: shape.data.httpStatus } }),
});

export const appRouter = t.router({
  sync: t.router({
    pushMessages: t.procedure.input(pushMessagesInput).mutation(async ({ input, ctx }) => {
      const stored = await storeMessages(input);
      const updates = input.updates?.length ?? 0;
      console.log(`sync pushed: messages=${input.messages.length} chats=${input.chats.length} client=${ctx.clientId} updates=${updates}`);
      return stored;
    }),
  }),
});

export type AppRouter = typeof appRouter;

// One read of the messages the call creates or updates (and, when the names are unknown, of the call's chats), then one
// batched write (all or nothing), at most one write per message: each message not yet stored is created, so a replay
// writes nothing and keeps its updatedAt; each update of a stored message writes only the fields whose value differs
// (merged, so fields it doesn't own stay), with a new updatedAt, and nothing when none does; an update of a message
// created in the same call is folded into its create, and one of a message not stored is dropped (never created);
// each chat is merged with only the fields F005 owns, and is not rewritten for an update.
async function storeMessages({ messages, updates = [], chats, namesUnknown = false }: PushMessagesInput): Promise<Stored> {
  const latest = new Map(updates.map((pushed) => [pushed.messageGuid, pushed]));
  const ids = [...new Set([...messages.map(({ messageGuid }) => messageGuid), ...latest.keys()])];
  const chatRefs = namesUnknown ? chats.map(({ chatGuid }) => db.collection('chats').doc(chatGuid)) : [];
  const read = await db.getAll(...ids.map((id) => db.collection('messages').doc(id)), ...chatRefs);
  const existing = new Map(read.slice(0, ids.length).map((snapshot) => [snapshot.id, snapshot]));
  const storedChats = read.slice(ids.length);
  const created = newDocuments(messages, existing);
  const batch = db.batch();
  const counts = applyUpdates(batch, [...latest.values()], existing, created);
  for (const [id, document] of created) batch.create(db.collection('messages').doc(id), document);
  chats.forEach((pushed, index) => {
    batch.set(db.collection('chats').doc(pushed.chatGuid), chatDocument(withStoredNames(pushed, storedChats[index])), { merge: true });
  });
  await batch.commit();
  return { stored: created.size, ...counts };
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

// Each update folded into its message's new document, written to its stored message, or dropped when neither is there.
function applyUpdates(batch: WriteBatch, updates: SyncedUpdate[], existing: Map<string, DocumentSnapshot>, created: Map<string, MessageDocument>): Omit<Stored, 'stored'> {
  const counts = { updated: 0, dropped: 0 };
  for (const pushed of updates) {
    const outcome = applyUpdate(batch, pushed, existing.get(pushed.messageGuid), created.get(pushed.messageGuid));
    if (outcome !== undefined) counts[outcome] += 1;
  }
  return counts;
}

// Whether this update changed its stored message or was dropped; neither when it was folded into a create or changed
// nothing.
function applyUpdate(batch: WriteBatch, pushed: SyncedUpdate, stored: DocumentSnapshot | undefined, creating: MessageDocument | undefined): keyof Omit<Stored, 'stored'> | undefined {
  if (creating !== undefined) {
    Object.assign(creating, updateFields(pushed));
    return undefined;
  }
  if (stored === undefined || !stored.exists) return 'dropped';
  return updateChanged(batch, stored, pushed) ? 'updated' : undefined;
}

// Writes the update's fields whose value differs from the stored message's, with a new updatedAt; whether any did. A
// field the update doesn't carry is left as stored.
function updateChanged(batch: WriteBatch, stored: DocumentSnapshot, pushed: SyncedUpdate): boolean {
  const current = stored.data() ?? {};
  const changed = Object.entries(updateFields(pushed)).filter(([field, value]) => !sameValue(value, current[field]));
  if (changed.length === 0) return false;
  batch.update(stored.ref, { ...Object.fromEntries(changed), updatedAt: FieldValue.serverTimestamp() });
  return true;
}

// The fields an update sets (only those it carries), as the messages document stores them.
function updateFields({ text, isOtp, editedAt, retractedAt }: SyncedUpdate): Record<string, unknown> {
  const fields = {
    text,
    isOtp,
    editedAt: editedAt === undefined ? undefined : timestamp(editedAt),
    retractedAt: retractedAt === undefined ? undefined : timestamp(retractedAt),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

// Times compare to the millisecond; a field not stored yet compares as null.
function sameValue(pushed: unknown, stored: unknown): boolean {
  if (pushed instanceof Timestamp && stored instanceof Timestamp) return pushed.toMillis() === stored.toMillis();
  return pushed === (stored ?? null);
}

type MessageDocument = ReturnType<typeof messageDocument>;

function messageDocument({ messageGuid: _id, sentAt, deliveredAt, readAt, editedAt = null, retractedAt, ...fields }: SyncedMessage) {
  return {
    ...fields,
    sentAt: timestamp(sentAt),
    deliveredAt: timestamp(deliveredAt),
    readAt: timestamp(readAt),
    editedAt: timestamp(editedAt),
    retractedAt: timestamp(retractedAt ?? null),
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

function chatDocument({ chatGuid: _id, lastMessageAt, ...fields }: SyncedChat) {
  return { ...fields, lastMessageAt: timestamp(lastMessageAt), syncedAt: FieldValue.serverTimestamp(), schemaVersion: SCHEMA_VERSION };
}

function timestamp(epochMs: number | null): Timestamp | null {
  return epochMs === null ? null : Timestamp.fromMillis(epochMs);
}
