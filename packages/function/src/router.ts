// The bridge's one tRPC router (D04), mounted at /trpc behind the Mac app's bearer check and the API-version check
// (index.ts). Procedures get the verified token's { uid, clientId } as context and take zod-checked input. Error
// answers never echo input: the formatter keeps only the error's code. F005 adds sync.pushMessages: the Mac's new
// chat.db rows, already decoded and named on the Mac (the bridge recomputes nothing), stored in one batched write.
import { initTRPC } from '@trpc/server';
import { FieldValue, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore';
import { z } from 'zod';
import { MAX_TEXT_LENGTH } from './api-contract.js';
import { db } from './firebase.js';

/** Who made the call: the verified access token's owner UID and OAuth client. */
export type Context = { uid: string; clientId: string };
export type PushMessagesInput = z.infer<typeof pushMessagesInput>;
export type SyncedMessage = PushMessagesInput['messages'][number];
export type SyncedChat = PushMessagesInput['chats'][number];

// One call carries at most this many messages and chats (D02: chunks of up to 200), so its batch stays under 400 writes.
const MAX_MESSAGES_PER_CALL = 200;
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
const epochMs = z.number().int().nonnegative().nullable();
const message = z.object({
  messageGuid: documentId,
  chatGuid: documentId,
  rowid: z.number().int().positive(),
  isFromMe: z.boolean(),
  senderHandle: handle.nullable(),
  senderName: name,
  service,
  text: z.string().max(MAX_TEXT_LENGTH).nullable(),
  isOtp: z.boolean(),
  sentAt: epochMs,
  deliveredAt: epochMs,
  readAt: epochMs,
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
const pushMessagesInput = z.object({
  messages: z.array(message).min(1).max(MAX_MESSAGES_PER_CALL),
  chats: z.array(chat).max(MAX_MESSAGES_PER_CALL),
  // True when the Mac couldn't read its Contacts for this call, so its null names are unknown (absent: false).
  namesUnknown: z.boolean().optional(),
});

const t = initTRPC.context<Context>().create({
  // Only the code leaves the bridge: a zod issue or a Firestore error can quote the input (text, handles, GUIDs).
  errorFormatter: ({ shape }) => ({ code: shape.code, message: shape.data.code, data: { code: shape.data.code, httpStatus: shape.data.httpStatus } }),
});

export const appRouter = t.router({
  sync: t.router({
    pushMessages: t.procedure.input(pushMessagesInput).mutation(async ({ input, ctx }) => {
      const stored = await storeMessages(input);
      console.log(`sync pushed: messages=${input.messages.length} chats=${input.chats.length} client=${ctx.clientId}`);
      return { stored };
    }),
  }),
});

export type AppRouter = typeof appRouter;

// One read of the messages already stored (and, when the names are unknown, of the call's chats), then one batched
// write (all or nothing): each message not yet stored is created, so a replay writes nothing and keeps its updatedAt;
// each chat is merged with only the fields F005 owns.
async function storeMessages({ messages, chats, namesUnknown = false }: PushMessagesInput): Promise<number> {
  const refs = messages.map(({ messageGuid }) => db.collection('messages').doc(messageGuid));
  const chatRefs = namesUnknown ? chats.map(({ chatGuid }) => db.collection('chats').doc(chatGuid)) : [];
  const read = await db.getAll(...refs, ...chatRefs);
  const existing = read.slice(0, refs.length);
  const storedChats = read.slice(refs.length);
  const batch = db.batch();
  const created = new Set<string>();
  existing.forEach((snapshot, index) => {
    const pushed = messages[index];
    if (snapshot.exists || pushed === undefined || created.has(pushed.messageGuid)) return;
    created.add(pushed.messageGuid);
    batch.create(snapshot.ref, messageDocument(pushed));
  });
  chats.forEach((pushed, index) => {
    batch.set(db.collection('chats').doc(pushed.chatGuid), chatDocument(withStoredNames(pushed, storedChats[index])), { merge: true });
  });
  await batch.commit();
  return created.size;
}

function messageDocument({ messageGuid: _id, sentAt, deliveredAt, readAt, ...fields }: SyncedMessage) {
  return {
    ...fields,
    sentAt: timestamp(sentAt),
    deliveredAt: timestamp(deliveredAt),
    readAt: timestamp(readAt),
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
