// How the read namespace (router.ts, F009) reads the cloud copy: the owner's chats, most recent first (all, or the ones
// a person is in), and a chat's thread, a page at a time, as the shapes the MCP read tools answer with. Reads only the
// chats and messages collections (and, for F011, system/settings' syncEpoch), with the Admin SDK, so they work whether
// or not the Mac is online. A one-time code (isOtp) is never read: the thread query leaves it out, so it takes no place
// on a page. message-store.ts owns writes. F010's search (message-search.ts) reuses the person forms, the document
// mappers and the hits (a message with its chat). F011 adds the messages stored since a cursor. F025: a person's phone
// number typed without its country code is read in the owner's default phone region. F018: every message read carries
// its trust (the owner's own, a trusted sender's or an untrusted one's), from one read of system/trustedUsers per call
// (trusted-people.ts); nothing stored changes. Nothing here logs.
import { FieldPath, type DocumentSnapshot, type Query, type Timestamp } from 'firebase-admin/firestore';
import { normalizeRecipient, type PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { settingsDocument, type StoredReaction } from './message-store.js';
import type { ListChatsInput, MessagesSinceInput, ReadThreadInput, SyncedChat } from './router.js';
import { getOwnerSettings } from './settings.js';
import { trustedSenders, type SenderCheck } from './trusted-people.js';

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
/** Whose words a message is: the owner's own, a sender on the owner's trusted list now, or anyone else's. */
export type Trust = 'owner' | 'trusted' | 'untrusted';
/** A message as the read tools give it: an unsent one has no text; attachments only when it has any. */
export type Message = {
  messageGuid: string;
  sentAt: string | null;
  service: SyncedChat['service'];
  from: Person;
  trust: Trust;
  text: string | null;
  edited: string | null;
  unsent: boolean;
  replyToGuid: string | null;
  reactions: { from: Person; type: string; emoji?: string; at: string | null }[];
  attachments?: { name: string | null; mimeType: string | null }[];
};
/** A message with its chat (chatGuid, name, group flag), so the agent can open the thread: a search hit, or a new message. */
export type MessageHit = Message & { chat: Pick<Chat, 'chatGuid' | 'name' | 'isGroup'> };
/** A stored chats or messages document as the mappers read it: a snapshot, or a search result. */
export type StoredDocument = Pick<DocumentSnapshot, 'id' | 'data'>;
/** A page of chats, and the chatGuid to page on from (null on the last page). */
export type ChatPage = { chats: Chat[]; nextBefore: string | null };
/** A page of a chat's thread, oldest first, and the messageGuid to page back from (null on the first page of the thread). */
export type ThreadPage = { chat: Chat; messages: Message[]; nextBefore: string | null };

/**
 * The messages stored after a cursor, in ROWID order, and the cursor to pass next; hasMore when the page was full. Stale
 * (no cursor, no messages) when the cursor is from before a rebuild.
 */
export type MessagesSincePage = { cursor: string; messages: MessageHit[]; hasMore: boolean; stale?: never } | { stale: true; cursor: null; messages: []; hasMore: false };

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
 * F011's opaque cursor: "v1.<syncEpoch>.<rowid>", the last chat.db ROWID the agent has seen in that epoch (D03: a ROWID
 * is valid for one syncEpoch). Each part fits in a safe integer.
 */
export const CURSOR_PATTERN = /^v1\.(\d{1,15})\.(\d{1,15})$/;

/**
 * A page of chats, most recent first: those a person is in (any participant handle in the forms their input may be
 * stored in), when one is named; after the chat `before`. Undefined when `before` names no chat.
 */
export async function listChats({ person, limit, before }: ListChatsInput): Promise<ChatPage | undefined> {
  let query: Query = db.collection('chats').orderBy('lastMessageAt', 'desc');
  if (person !== undefined) query = query.where('participantHandles', 'array-contains-any', storedHandleForms(person, (await getOwnerSettings()).defaultPhoneRegion));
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
  const [[stored, start], isTrusted] = await Promise.all([db.getAll(...refs), trustedSenders()]);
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
  const newestFirst = docs.map((message) => messageOf(message, names, isTrusted));
  return { chat, messages: newestFirst.toReversed(), nextBefore: newestFirst.length === limit ? (newestFirst.at(-1)?.messageGuid ?? null) : null };
}

/**
 * The messages stored after the cursor, a page of at most `limit` at a time, in chat.db ROWID order: the Mac stores rows
 * in ROWID order, one atomic call at a time, so a later page never holds a ROWID before this one's. With no cursor, a
 * starting cursor (the newest stored ROWID) and no messages. A one-time code, or a message whose chat isn't stored, is
 * left out but still moves the cursor past it, so a page may hold fewer than `limit` messages, even none, while hasMore.
 * Known limitation: a starting cursor taken while a rebuild's reload is still running sees the rest of the reload as new.
 */
export async function messagesSince({ cursor, limit }: MessagesSinceInput): Promise<MessagesSincePage> {
  const epoch = await syncEpoch();
  if (cursor === undefined) return { cursor: cursorOf(epoch, await newestRowid()), messages: [], hasMore: false };
  const after = rowidAfter(cursor, epoch);
  if (after === undefined) return { stale: true, cursor: null, messages: [], hasMore: false };
  const { docs } = await db.collection('messages').where('rowid', '>', after).orderBy('rowid').limit(limit).get();
  const last = docs.at(-1);
  return { cursor: last === undefined ? cursor : cursorOf(epoch, last.get('rowid')), messages: await hitsOf(docs.filter(isNotOtp)), hasMore: docs.length === limit };
}

// The current syncEpoch: system/settings' data.syncEpoch, 0 when not stored (no rebuild yet).
async function syncEpoch(): Promise<number> {
  const epoch: unknown = (await settingsDocument().get()).get('data.syncEpoch');
  return typeof epoch === 'number' ? epoch : 0;
}

// The newest stored message's ROWID, 0 when none is stored.
async function newestRowid(): Promise<number> {
  const { docs } = await db.collection('messages').orderBy('rowid', 'desc').limit(1).get();
  return (docs[0]?.get('rowid') as number | undefined) ?? 0;
}

function cursorOf(epoch: number, rowid: number): string {
  return `v1.${epoch}.${rowid}`;
}

// The ROWID a cursor (as CURSOR_PATTERN takes it) is at; undefined when it is from another syncEpoch (stale).
function rowidAfter(cursor: string, epoch: number): number | undefined {
  const [, cursorEpoch, rowid] = CURSOR_PATTERN.exec(cursor) ?? [];
  return Number(cursorEpoch) === epoch ? Number(rowid) : undefined;
}

/**
 * The forms a person's phone number or email may be stored in as a participant handle (E.164, a lowercase email, or
 * chat.db's raw handle): the input trimmed; an email lowercased; a phone number's digits, with "+", and (F025) as the
 * recipient rule reads its digits in this region (US: "+1" for a 10-digit number).
 */
export function storedHandleForms(person: string, region: PhoneRegion = 'US'): string[] {
  const trimmed = person.trim();
  if (trimmed.includes('@')) return [...new Set([trimmed, trimmed.toLowerCase()])];
  const digits = trimmed.replace(/\D/g, '');
  const read = normalizeRecipient(digits, region);
  const phones = digits === '' ? [] : [digits, `+${digits}`, ...(read.kind === 'handle' ? [read.handle] : [])];
  return [...new Set([trimmed, ...phones])];
}

// Whether this message is one of the chat's thread as the reads show it: stored, in this chat, and not a one-time code.
function isShownIn(message: DocumentSnapshot, chatGuid: string): boolean {
  return message.exists && message.get('chatGuid') === chatGuid && message.get('isOtp') === false;
}

/**
 * These messages as hits, each with its chat, read in one call (with the trusted list, F018); a message whose chat isn't
 * stored is left out.
 */
export async function hitsOf(messages: StoredDocument[]): Promise<MessageHit[]> {
  const [chats, isTrusted] = await Promise.all([storedChats(messages), trustedSenders()]);
  return messages.flatMap((message) => hitOf(message, chats, isTrusted));
}

/** Whether a stored message is not a one-time code. */
export function isNotOtp(message: StoredDocument): boolean {
  return message.data()?.['isOtp'] === false;
}

// The messages' chats, read in one call, by chatGuid.
async function storedChats(messages: StoredDocument[]): Promise<Map<string, Chat>> {
  const chatGuids = [...new Set(messages.map(chatGuidOf))];
  if (chatGuids.length === 0) return new Map();
  const snapshots = await db.getAll(...chatGuids.map((chatGuid) => db.collection('chats').doc(chatGuid)));
  return new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, chatOf(snapshot)]));
}

// A message as a hit, its reactors named from its chat; none when its chat isn't stored (there is no thread to open).
function hitOf(message: StoredDocument, chats: Map<string, Chat>, isTrusted: SenderCheck): MessageHit[] {
  const chat = chats.get(chatGuidOf(message));
  if (chat === undefined) return [];
  const { chatGuid, name, isGroup } = chat;
  return [{ ...messageOf(message, participantNames(chat), isTrusted), chat: { chatGuid, name, isGroup } }];
}

function chatGuidOf(message: StoredDocument): string {
  return String(message.data()?.['chatGuid']);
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
function participantNames(chat: Chat): Map<string, string | null> {
  return new Map(chat.participants.map(({ handle, name }) => [handle, name]));
}

/**
 * A message with its sender and reactors named (a reactor's name is the chat's participant name for their handle), and
 * its trust.
 */
function messageOf(snapshot: StoredDocument, names: Map<string, string | null>, isTrusted: SenderCheck): Message {
  const message = snapshot.data() as StoredMessage;
  const unsent = message.retractedAt != null;
  const from = message.isFromMe ? OWNER : { handle: message.senderHandle ?? null, name: message.senderName ?? null, isMe: false };
  return {
    messageGuid: snapshot.id,
    sentAt: isoOf(message.sentAt),
    service: message.service,
    from,
    trust: trustOf(from, isTrusted),
    text: unsent ? null : (message.text ?? null),
    edited: isoOf(message.editedAt),
    unsent,
    replyToGuid: message.replyToGuid ?? null,
    reactions: (message.reactions ?? []).map((reaction) => reactionOf(reaction, names)),
    ...attachmentsOf(message.attachments),
  };
}

function trustOf({ isMe, handle }: Person, isTrusted: SenderCheck): Trust {
  if (isMe) return 'owner';
  return isTrusted(handle) ? 'trusted' : 'untrusted';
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

/** A stored time as an ISO string; null when there is none. */
export function isoOf(time: Timestamp | null | undefined): string | null {
  return time ? time.toDate().toISOString() : null;
}
