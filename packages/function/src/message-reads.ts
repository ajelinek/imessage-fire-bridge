// Reads of the cloud copy for the MCP read tools: chats, threads and messages since a cursor, so they work with the Mac offline.
// A one-time code is never returned, and every message carries its sender's trust. message-store.ts owns writes. Nothing here logs.
import { FieldPath, type DocumentSnapshot, type Query, type Timestamp } from 'firebase-admin/firestore';
import { normalizeRecipient, type PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { settingsDocument, type StoredReaction } from './message-store.js';
import type { ListChatsInput, MessagesSinceInput, ReadThreadInput, SyncedChat } from './router.js';
import { getOwnerSettings } from './settings.js';
import { trustedSenders, type SenderCheck } from './trusted-people.js';

/** Someone in a chat: their handle and Contacts name (null when unknown), or the owner (isMe, no handle or name). */
export type Person = { handle: string | null; name: string | null; isMe: boolean };
/** Times are ISO strings. */
export type Chat = {
  chatGuid: string;
  name: string | null;
  isGroup: boolean;
  service: SyncedChat['service'];
  participants: { handle: string; name: string | null }[];
  lastMessageAt: string | null;
};
/** trusted: the sender is on the owner's trusted list now. */
export type Trust = 'owner' | 'trusted' | 'untrusted';
/** An unsent message has no text; attachments appear only when it has any. */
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
/** A message with enough of its chat for the agent to open the thread. */
export type MessageHit = Message & { chat: Pick<Chat, 'chatGuid' | 'name' | 'isGroup'> };
/** A snapshot or a search result. */
export type StoredDocument = Pick<DocumentSnapshot, 'id' | 'data'>;
/** nextBefore is null on the last page. */
export type ChatPage = { chats: Chat[]; nextBefore: string | null };
/** Oldest first; nextBefore is null on the thread's first page. */
export type ThreadPage = { chat: Chat; messages: Message[]; nextBefore: string | null };

/** stale when the cursor is from before a reset. */
export type MessagesSincePage = { cursor: string; messages: MessageHit[]; hasMore: boolean; stale?: never } | { stale: true; cursor: null; messages: []; hasMore: false };

type StoredChat = Pick<SyncedChat, 'service' | 'isGroup' | 'displayName' | 'participants'> & { lastMessageAt: Timestamp | null };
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

// The owner's own tapbacks are stored as "me"; others by the sender's handle.
const OWNER_REACTION = 'me';
const OWNER: Person = { handle: null, name: null, isMe: true };
/** Opaque cursor "v1.<syncEpoch>.<rowid>": a ROWID is valid only within one syncEpoch. Each part fits in a safe integer. */
export const CURSOR_PATTERN = /^v1\.(\d{1,15})\.(\d{1,15})$/;

/** Most recent first, optionally only a person's chats. Undefined when `before` names no chat. */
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
 * The query leaves one-time codes out, so they take no place on a page. Undefined when the chat isn't stored or
 * `before` names no message the thread shows.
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
 * In ROWID order: the Mac stores rows in that order, one atomic call at a time, so a later page never holds an earlier
 * ROWID. Skipped messages (one-time codes, unstored chats) still advance the cursor, so a page may be short while hasMore.
 * Known limitation: a starting cursor taken during a reset's reload sees the rest of the reload as new.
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

// 0 when not stored (no reset yet).
async function syncEpoch(): Promise<number> {
  const epoch: unknown = (await settingsDocument().get()).get('data.syncEpoch');
  return typeof epoch === 'number' ? epoch : 0;
}

async function newestRowid(): Promise<number> {
  const { docs } = await db.collection('messages').orderBy('rowid', 'desc').limit(1).get();
  return (docs[0]?.get('rowid') as number | undefined) ?? 0;
}

function cursorOf(epoch: number, rowid: number): string {
  return `v1.${epoch}.${rowid}`;
}

// undefined when the cursor is from another syncEpoch (stale).
function rowidAfter(cursor: string, epoch: number): number | undefined {
  const [, cursorEpoch, rowid] = CURSOR_PATTERN.exec(cursor) ?? [];
  return Number(cursorEpoch) === epoch ? Number(rowid) : undefined;
}

/**
 * Every form a person's handle may be stored in (E.164, lowercase email, or chat.db's raw handle). A phone number typed
 * without a country code is also read in this region (US: "+1" for 10 digits).
 */
export function storedHandleForms(person: string, region: PhoneRegion = 'US'): string[] {
  const trimmed = person.trim();
  if (trimmed.includes('@')) return [...new Set([trimmed, trimmed.toLowerCase()])];
  const digits = trimmed.replace(/\D/g, '');
  const read = normalizeRecipient(digits, region);
  const phones = digits === '' ? [] : [digits, `+${digits}`, ...(read.kind === 'handle' ? [read.handle] : [])];
  return [...new Set([trimmed, ...phones])];
}

function isShownIn(message: DocumentSnapshot, chatGuid: string): boolean {
  return message.exists && message.get('chatGuid') === chatGuid && message.get('isOtp') === false;
}

/** Chats and the trusted list are read in one call; a message whose chat isn't stored is left out. */
export async function hitsOf(messages: StoredDocument[]): Promise<MessageHit[]> {
  const [chats, isTrusted] = await Promise.all([storedChats(messages), trustedSenders()]);
  return messages.flatMap((message) => hitOf(message, chats, isTrusted));
}

export function isNotOtp(message: StoredDocument): boolean {
  return message.data()?.['isOtp'] === false;
}

async function storedChats(messages: StoredDocument[]): Promise<Map<string, Chat>> {
  const chatGuids = [...new Set(messages.map(chatGuidOf))];
  if (chatGuids.length === 0) return new Map();
  const snapshots = await db.getAll(...chatGuids.map((chatGuid) => db.collection('chats').doc(chatGuid)));
  return new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, chatOf(snapshot)]));
}

// None when its chat isn't stored: there is no thread to open.
function hitOf(message: StoredDocument, chats: Map<string, Chat>, isTrusted: SenderCheck): MessageHit[] {
  const chat = chats.get(chatGuidOf(message));
  if (chat === undefined) return [];
  const { chatGuid, name, isGroup } = chat;
  return [{ ...messageOf(message, participantNames(chat), isTrusted), chat: { chatGuid, name, isGroup } }];
}

function chatGuidOf(message: StoredDocument): string {
  return String(message.data()?.['chatGuid']);
}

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

/** For naming a message's reactors. */
function participantNames(chat: Chat): Map<string, string | null> {
  return new Map(chat.participants.map(({ handle, name }) => [handle, name]));
}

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

// Names and MIME types only (captions are already in the text).
function attachmentsOf(attachments: StoredMessage['attachments'] = []): Pick<Message, 'attachments'> {
  if (attachments.length === 0) return {};
  return { attachments: attachments.map(({ name, mimeType }) => ({ name: name ?? null, mimeType: mimeType ?? null })) };
}

export function isoOf(time: Timestamp | null | undefined): string | null {
  return time ? time.toDate().toISOString() : null;
}
