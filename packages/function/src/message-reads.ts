// How the read namespace (router.ts, F009) reads the cloud copy: the owner's chats, most recent first (all, or the ones
// a person is in), and a chat's thread, a page at a time, as the shapes the MCP read tools answer with. Reads only the
// chats and messages collections, with the Admin SDK, so they work whether or not the Mac is online. A one-time code
// (isOtp) is never read: the thread query leaves it out, so it takes no place on a page. message-store.ts owns writes.
// F010's search (message-search.ts) reuses the person forms and the document mappers. Nothing here logs.
import { FieldPath, type DocumentSnapshot, type Query, type Timestamp } from 'firebase-admin/firestore';
import { db } from './firebase.js';
import type { StoredReaction } from './message-store.js';
import type { ListChatsInput, ReadThreadInput, SyncedChat } from './router.js';

/** Someone in a chat: their handle and Contacts name (null when unknown), or the owner (isMe, no handle or name). */
export type Person = { handle: string | null; name: string | null; isMe: boolean };
/** A chat as the read tools give it; times are ISO strings. */
export type Chat = {
  chatGuid: string;
  name: string | null;
  isGroup: boolean;
  service: SyncedChat['service'];
  participants: { handle: string; name: string | null }[];
  lastMessageAt: string | null;
};
/** A message as the read tools give it: an unsent one has no text; attachments only when it has any. */
export type Message = {
  messageGuid: string;
  sentAt: string | null;
  service: SyncedChat['service'];
  from: Person;
  text: string | null;
  edited: string | null;
  unsent: boolean;
  replyToGuid: string | null;
  reactions: { from: Person; type: string; emoji?: string; at: string | null }[];
  attachments?: { name: string | null; mimeType: string | null }[];
};
/** A stored chats or messages document as the mappers read it: a snapshot, or a search result. */
export type StoredDocument = Pick<DocumentSnapshot, 'id' | 'data'>;
/** A page of chats, and the chatGuid to page on from (null on the last page). */
export type ChatPage = { chats: Chat[]; nextBefore: string | null };
/** A page of a chat's thread, oldest first, and the messageGuid to page back from (null on the first page of the thread). */
export type ThreadPage = { chat: Chat; messages: Message[]; nextBefore: string | null };

/** The fields of a chats document the reads use (D03). */
type StoredChat = Pick<SyncedChat, 'service' | 'isGroup' | 'displayName' | 'participants'> & { lastMessageAt: Timestamp | null };
/** The fields of a messages document the reads use (D03). */
type StoredMessage = {
  chatGuid: string;
  isOtp: boolean;
  isFromMe: boolean;
  senderHandle: string | null;
  senderName: string | null;
  service: SyncedChat['service'];
  text: string | null;
  sentAt: Timestamp | null;
  editedAt?: Timestamp | null;
  retractedAt?: Timestamp | null;
  replyToGuid?: string | null;
  reactions?: StoredReaction[];
  attachments?: { name: string | null; mimeType: string | null }[];
};

// How the owner's own tapbacks are stored (D03: "me", else the sender's handle).
const OWNER_REACTION = 'me';
const OWNER: Person = { handle: null, name: null, isMe: true };

/**
 * A page of chats, most recent first: those a person is in (any participant handle in the forms their input may be
 * stored in), when one is named; after the chat `before`. Undefined when `before` names no chat.
 */
export async function listChats({ person, limit, before }: ListChatsInput): Promise<ChatPage | undefined> {
  let query: Query = db.collection('chats').orderBy('lastMessageAt', 'desc');
  if (person !== undefined) query = query.where('participantHandles', 'array-contains-any', storedHandleForms(person));
  if (before !== undefined) {
    const start = await db.collection('chats').doc(before).get();
    if (!start.exists) return undefined;
    query = query.startAfter(start);
  }
  const { docs } = await query.limit(limit).get();
  const chats = docs.map(chatOf);
  return { chats, nextBefore: chats.length === limit ? (chats.at(-1)?.chatGuid ?? null) : null };
}

/**
 * A page of a chat's thread, oldest first: its newest messages that are not one-time codes, or those before the message
 * `before`. Undefined when the chat isn't stored, or `before` names no message of this chat that the thread shows.
 */
export async function readThread({ chatGuid, limit, before }: ReadThreadInput): Promise<ThreadPage | undefined> {
  const refs = [db.collection('chats').doc(chatGuid), ...(before === undefined ? [] : [db.collection('messages').doc(before)])];
  const [stored, start] = await db.getAll(...refs);
  if (!stored?.exists || (start !== undefined && !isShownIn(start, chatGuid))) return undefined;
  let query = db
    .collection('messages')
    .where('chatGuid', '==', chatGuid)
    .where('isOtp', '==', false)
    .orderBy('sentAt', 'desc')
    .orderBy(FieldPath.documentId(), 'desc');
  if (start !== undefined) query = query.startAfter(start);
  const { docs } = await query.limit(limit).get();
  const chat = chatOf(stored);
  const names = participantNames(chat);
  const newestFirst = docs.map((message) => messageOf(message, names));
  return { chat, messages: newestFirst.toReversed(), nextBefore: newestFirst.length === limit ? (newestFirst.at(-1)?.messageGuid ?? null) : null };
}

/**
 * The forms a person's phone number or email may be stored in as a participant handle (E.164, a lowercase email, or
 * chat.db's raw handle): the input trimmed; an email lowercased; a phone number's digits, with "+", and with "+1" for a
 * 10-digit (North American) number.
 */
export function storedHandleForms(person: string): string[] {
  const trimmed = person.trim();
  if (trimmed.includes('@')) return [...new Set([trimmed, trimmed.toLowerCase()])];
  const digits = trimmed.replace(/\D/g, '');
  const phones = digits === '' ? [] : [digits, `+${digits}`, ...(digits.length === 10 ? [`+1${digits}`] : [])];
  return [...new Set([trimmed, ...phones])];
}

// Whether this message is one of the chat's thread as the reads show it: stored, in this chat, and not a one-time code.
function isShownIn(message: DocumentSnapshot, chatGuid: string): boolean {
  return message.exists && message.get('chatGuid') === chatGuid && message.get('isOtp') === false;
}

/** A stored chat as the read tools give it. */
export function chatOf(snapshot: StoredDocument): Chat {
  const { service, isGroup, displayName = null, participants = [], lastMessageAt = null } = snapshot.data() as Partial<StoredChat>;
  return {
    chatGuid: snapshot.id,
    name: displayName,
    isGroup: isGroup === true,
    service: service ?? 'iMessage',
    participants: participants.map(({ handle, name }) => ({ handle, name: name ?? null })),
    lastMessageAt: isoOf(lastMessageAt),
  };
}

/** A chat's participants' names by handle, for naming a message's reactors. */
export function participantNames(chat: Chat): Map<string, string | null> {
  return new Map(chat.participants.map(({ handle, name }) => [handle, name]));
}

/** A message with its sender and reactors named: a reactor's name is the chat's participant name for their handle. */
export function messageOf(snapshot: StoredDocument, names: Map<string, string | null>): Message {
  const message = snapshot.data() as StoredMessage;
  const unsent = message.retractedAt != null;
  return {
    messageGuid: snapshot.id,
    sentAt: isoOf(message.sentAt),
    service: message.service,
    from: message.isFromMe ? OWNER : { handle: message.senderHandle ?? null, name: message.senderName ?? null, isMe: false },
    text: unsent ? null : (message.text ?? null),
    edited: isoOf(message.editedAt),
    unsent,
    replyToGuid: message.replyToGuid ?? null,
    reactions: (message.reactions ?? []).map((reaction) => reactionOf(reaction, names)),
    ...attachmentsOf(message.attachments),
  };
}

function reactionOf({ from, type, emoji, at }: StoredReaction, names: Map<string, string | null>): Message['reactions'][number] {
  const reactor = from === OWNER_REACTION ? OWNER : { handle: from, name: names.get(from) ?? null, isMe: false };
  return { from: reactor, type, ...(emoji === undefined ? {} : { emoji }), at: isoOf(at) };
}

// A message's attachments' names and MIME types, only when it has any (their captions are already in its text).
function attachmentsOf(attachments: StoredMessage['attachments'] = []): Pick<Message, 'attachments'> {
  if (attachments.length === 0) return {};
  return { attachments: attachments.map(({ name, mimeType }) => ({ name: name ?? null, mimeType: mimeType ?? null })) };
}

function isoOf(time: Timestamp | null | undefined): string | null {
  return time ? time.toDate().toISOString() : null;
}
