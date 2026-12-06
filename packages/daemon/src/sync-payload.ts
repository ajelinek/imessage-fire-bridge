// What live message sync (F005, sync.ts) sends for chat.db's rows: each row's stored services and text, each tapback's
// reaction on its message (F006), and one sync call's input (sync.pushMessages) of messages, their chats and those
// reactions, or (F006, sync-changes.ts) of updates to stored messages (edits, unsends and receipts), within the call
// body's byte limit, within the bridge's insert limits (Q1: a handle it would refuse is left out, a name over its limit
// is cut, a chat keeps its first participants, each counted for the log; F007: a message whose own Messages ID or chat
// GUID it would refuse is left out; F008: an attachment whose Messages attachment ID it would refuse, and those past its
// per-message limit, are left out, a longer name cut and a longer MIME type sent as null). A message's text stays its
// body; its attachments carry the captions the Mac made for them (sync.ts), and never a file's path; its isOtp is
// judged over the text the bridge stores, the body with those captions (api-contract.ts's textWithCaptions). Nothing
// here logs.
import {
  cutToLength,
  isDocumentId,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EMOJI_LENGTH,
  MAX_HANDLE_LENGTH,
  MAX_MIME_TYPE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PARTICIPANTS,
  MAX_TEXT_LENGTH,
  textWithCaptions,
} from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedAttachment, SyncedChat, SyncedMessage, SyncedReaction, SyncedUpdate } from '../../function/src/router.js';
import { decodeAttributedBody } from './attributed-body.js';
import type { ChatDb, ChatDbAttachment, ChatDbRow } from './chat-db.js';
import type { ContactNames } from './contacts.js';
import { isOneTimeCode } from './one-time-code.js';

/** A message row with its chat link (the only kind sent). */
export type LinkedRow = ChatDbRow & { chatId: number; chatGuid: string };
/**
 * A linked row with the service it is stored on, for the message and for its chat, the text it is stored with and
 * whether that text was withheld, the same for the message it answers (resolved once, as it is read), and (F008) the
 * attachments it is sent with and the captions made for them, by Messages attachment ID.
 */
export type SentRow = LinkedRow & { messageService: SyncedMessage['service']; chatStoredService: SyncedChat['service'] } & MessageText & ReplyLink & SentAttachments;
/** The attachments a message is sent with (F008), and the captions made for them by Messages attachment ID (none yet). */
type SentAttachments = { attachments: ChatDbAttachment[]; captions: ReadonlyMap<string, string> };
/** A tapback row with the reaction it puts on its message (F006). */
export type ReactionRow = ChatDbRow & { reaction: SyncedReaction };
/**
 * A message's stored text, whether the row held a text that is withheld (stored as null): unreadable or too long, and
 * when it was unsent (null when it wasn't).
 */
type MessageText = { storedText: string | null; textWithheld: boolean; unsentAt: number | null };
/**
 * The Messages ID of the message an inline reply answers (F006), as stored (null for none), and whether the row named
 * one that is withheld (stored as null): one the bridge would refuse as a document id.
 */
type ReplyLink = { storedReplyToGuid: string | null; replyWithheld: boolean };
/**
 * The state a stored message has for its row (F006), as an insert or an update carries it: an unsent message's text,
 * isOtp and unsend time (retractedAt), or any other's text, isOtp and edit time; and its delivered and read times.
 */
type StoredState = { text: string | null; isOtp: boolean; editedAt?: number; retractedAt?: number; deliveredAt?: number; readAt?: number };
/** One item a call may carry: the bytes it adds to the call's body, and how it is put in the call once it fits. */
type CallItem = { bytes: number; add(): void };
/**
 * What one message a call carries left out or cut to the bridge's insert limits (Q1), with its chat when the call
 * carries that chat for it: its sender's handle, the names cut, and the chat's participants left out.
 */
export type RowTrims = { rowid: number; handles: number; names: number; participants: number };
/** One call (sync.pushMessages's input), and what each of its messages left out or cut to the bridge's limits. */
type PushCall = { input: PushMessagesInput; trims: RowTrims[] };
/** A Contacts name for a handle, cut to the bridge's limit. */
type NameFor = (handle: string) => string | null;

// A call's body (its input as JSON, in UTF-8, as the app's tRPC client sends it) is at most 1 MiB.
const MAX_CALL_BODY_BYTES = 1_048_576;
// chat.style for a group chat.
const GROUP_STYLE = 43;
// The services the cloud copy stores, as chat.db names them; MMS is derived (an SMS in a group or with an attachment).
const SERVICES: ReadonlySet<string> = new Set<SyncedMessage['service']>(['iMessage', 'RCS', 'SMS']);
// A message with no captions made for its attachments.
const NO_CAPTIONS: ReadonlyMap<string, string> = new Map();
// The object-replacement character Messages puts in a message's text where an attachment goes.
const ATTACHMENT_PLACEHOLDER = '\uFFFC';
// The tapback kinds the cloud copy stores, in Messages' order: associated_message_type 2000 (love) to 2006 (emoji);
// taking one back is its type plus REMOVED_TAPBACK (3000 to 3006).
const FIRST_TAPBACK = 2000;
const REMOVED_TAPBACK = 1000;
const TAPBACK_TYPES: readonly SyncedReaction['type'][] = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'];
// What a tapback puts before its message's Messages ID: a part of it ("p:<n>/"; the message is stored as a whole) or
// "bp:".
const TARGET_PREFIX = /^(?:p:\d+\/|bp:)/;

/**
 * One call: the first of these messages and reactions, in order, whose call body stays within the limit (always at
 * least one), and each of their messages' chats, with the chat's newest sentAt in the call (reactions only when there
 * are tapback rows); namesUnknown when the Contacts couldn't be read, so the bridge keeps the names it has. The body is
 * counted as it grows (callBytesAdded). Each message's trims are counted as it and its chat are built.
 */
export function pushInput(rows: (SentRow | ReactionRow)[], chatDb: ChatDb, names: ContactNames): PushCall {
  const reactions: SyncedReaction[] = [];
  const input: PushMessagesInput = { messages: [], chats: [], ...(rows.some(isReactionRow) ? { reactions } : {}), ...(names.readable ? {} : { namesUnknown: true }) };
  const trims: RowTrims[] = [];
  const chats = new Map<string, SyncedChat>();
  const messageItem = (row: SentRow): CallItem => {
    const rowTrims = { rowid: row.rowid, handles: senderLeftOut(row) ? 1 : 0, names: 0, participants: 0 };
    const nameFor = cutNames(names, rowTrims);
    const message = syncedMessage(row, nameFor);
    const known = chats.get(row.chatGuid);
    const chat = known ?? syncedChat(row, chatDb.participants(row.chatId), nameFor, rowTrims);
    const add = (): void => {
      chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, row.sentAt ?? 0) || null;
      chats.set(row.chatGuid, chat);
      input.messages.push(message);
      trims.push(rowTrims);
    };
    return { bytes: callBytesAdded(message, chat, known === undefined), add };
  };
  fillCall(input, rows, (row) => (isReactionRow(row) ? listItem(reactions, row.reaction) : messageItem(row)));
  input.chats = [...chats.values()];
  return { input, trims };
}

/**
 * Whether this row is a tapback or takes one back (one the cloud copy stores as a reaction; any other attached row is
 * skipped).
 */
export function isTapback({ associatedMessageType }: ChatDbRow): boolean {
  return tapbackKind(associatedMessageType) !== undefined;
}

// A tapback row's kind, with removed when it takes a tapback of that kind back; undefined for any other row.
function tapbackKind(associatedMessageType: number): Pick<SyncedReaction, 'type' | 'removed'> | undefined {
  const removed = associatedMessageType >= FIRST_TAPBACK + REMOVED_TAPBACK;
  const type = TAPBACK_TYPES[associatedMessageType - FIRST_TAPBACK - (removed ? REMOVED_TAPBACK : 0)];
  if (type === undefined) return undefined;
  return removed ? { type, removed: true } : { type };
}

/**
 * The tapback's row with the reaction it puts on its message, which needs no chat link or stored service: from "me"
 * for the owner's, else its sender's stored handle; its type; the emoji for the emoji type only; its sent time; and
 * removed when it takes back its sender's tapback of that type. Undefined for a row that is no tapback, one with no
 * sent time, or one beyond the bridge's limits (dropped, so the call is never refused).
 */
export function reactionRow(row: ChatDbRow): ReactionRow | undefined {
  const kind = tapbackKind(row.associatedMessageType);
  if (kind === undefined || row.sentAt === null) return undefined;
  const messageGuid = row.associatedMessageGuid?.replace(TARGET_PREFIX, '') ?? '';
  const from = row.isFromMe !== 0 ? 'me' : (senderOf(row) ?? '');
  const emoji = kind.type === 'emoji' ? { emoji: row.associatedMessageEmoji ?? '' } : {};
  const reaction = { messageGuid, from, ...kind, ...emoji, at: row.sentAt };
  return withinLimits(reaction) ? { ...row, reaction } : undefined;
}

function isReactionRow(row: SentRow | ReactionRow): row is ReactionRow {
  return 'reaction' in row;
}

// Whether the bridge takes a reaction's Messages ID (a document id), sender and emoji (when it has one): each non-empty
// and within its limit.
function withinLimits({ messageGuid, from, emoji }: SyncedReaction): boolean {
  const emojiTaken = emoji === undefined || (emoji.length > 0 && emoji.length <= MAX_EMOJI_LENGTH);
  return isDocumentId(messageGuid) && isHandle(from) && emojiTaken;
}

/**
 * One call of updates (F006): the first of these, in order, whose call body stays within the limit (always at least
 * one).
 */
export function updatesInput(updates: SyncedUpdate[]): PushMessagesInput & { updates: SyncedUpdate[] } {
  const input = { messages: [], chats: [], updates: [] as SyncedUpdate[] };
  fillCall(input, updates, (update) => listItem(input.updates, update));
  return input;
}

/** The update a stored message gets for this row's current state (F006). */
export function syncedUpdate(row: SentRow): SyncedUpdate {
  return { messageGuid: row.guid, ...messageState(row, senderOf(row)) };
}

// The one place a stored message's state is derived from its row (F006): an unsent message has text null, isOtp false
// and retractedAt its unsend time, and no editedAt (the unsend's edit time is not an edit, so an editedAt stored for an
// earlier edit stays); any other has its text, isOtp (judged over that text with its attachments' captions, F008; an
// update's row carries none, so the bridge keeps a captioned message's flag) and edit time when edited, and no
// retractedAt; either has its delivered and read times when the row has them (so no stored time is ever cleared; an
// insert stores the missing ones as null).
function messageState(row: SentRow, senderHandle: string | null): StoredState {
  const { deliveredAt, readAt } = row;
  const receipts = { ...(deliveredAt === null ? {} : { deliveredAt }), ...(readAt === null ? {} : { readAt }) };
  if (row.unsentAt !== null) return { text: null, isOtp: false, retractedAt: row.unsentAt, ...receipts };
  const text = row.storedText;
  const withCaptions = textWithCaptions(text, syncedAttachments(row));
  const state = { text, isOtp: isOneTimeCode({ senderHandle, text: withCaptions }), ...receipts };
  return row.editedAt === null ? state : { ...state, editedAt: row.editedAt };
}

// Puts each item in the call, in order, while the call's body (counted from the input as it starts) stays within the
// limit; the first always goes in.
function fillCall<T>(input: PushMessagesInput, items: T[], item: (value: T) => CallItem): void {
  let bytes = jsonBytes(input);
  for (const [index, value] of items.entries()) {
    const { bytes: added, add } = item(value);
    if (index > 0 && bytes + added > MAX_CALL_BODY_BYTES) return;
    bytes += added;
    add();
  }
}

// An item a call's list carries as it is (an update or a reaction): its bytes, with a comma.
function listItem<T>(list: T[], value: T): CallItem {
  return { bytes: jsonBytes(value) + 1, add: () => list.push(value) };
}

// The bytes a message adds to a call's body, and its chat's when new to the call (at its longest lastMessageAt), with
// commas.
function callBytesAdded(message: SyncedMessage, chat: SyncedChat, newChat: boolean): number {
  return jsonBytes(message) + 1 + (newChat ? jsonBytes({ ...chat, lastMessageAt: Number.MAX_SAFE_INTEGER }) + 1 : 0);
}

// The size in bytes of this value as JSON in UTF-8.
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function syncedMessage(row: SentRow, nameFor: NameFor): SyncedMessage {
  const senderHandle = senderOf(row);
  return {
    messageGuid: row.guid,
    chatGuid: row.chatGuid,
    rowid: row.rowid,
    isFromMe: row.isFromMe !== 0,
    senderHandle,
    senderName: senderHandle === null ? null : nameFor(senderHandle),
    service: row.messageService,
    ...messageState(row, senderHandle),
    replyToGuid: row.storedReplyToGuid,
    sentAt: row.sentAt,
    deliveredAt: row.deliveredAt,
    readAt: row.readAt,
    error: row.error,
    ...(row.attachments.length > 0 ? { attachments: syncedAttachments(row) } : {}),
  };
}

// This row's attachments as the bridge stores them, with their captions (F008).
function syncedAttachments(row: SentRow): SyncedAttachment[] {
  return row.attachments.map((attachment) => syncedAttachment(attachment, row.captions));
}

// An attachment as the bridge stores it (F008): its ID, its name cut to the bridge's limit, its MIME type (null when
// over the limit) and its caption, when one was made.
function syncedAttachment({ guid, name, mimeType }: ChatDbAttachment, captions: ReadonlyMap<string, string>): SyncedAttachment {
  const caption = captions.get(guid);
  const storedMimeType = mimeType !== null && mimeType.length <= MAX_MIME_TYPE_LENGTH ? mimeType : null;
  return { guid, name: name === null ? null : cutToLength(name, MAX_NAME_LENGTH), mimeType: storedMimeType, ...(caption === undefined ? {} : { caption }) };
}

/**
 * The attachments of this row a captioner captions (F008): those it is sent with that have a file, in order; none for
 * an unsent message.
 */
export function captionedAttachments(row: ChatDbRow, attachments: ChatDbAttachment[]): ChatDbAttachment[] {
  return unsentAtOf(row) === null ? sentAttachments(attachments).filter(({ path }) => path !== null) : [];
}

// The attachments a message is sent with: those whose Messages attachment ID the bridge takes, up to its limit.
function sentAttachments(attachments: ChatDbAttachment[]): ChatDbAttachment[] {
  return attachments.filter(({ guid }) => isDocumentId(guid)).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
}

// The message's sender as stored: the owner's own messages carry none (Messages still sets the other person's handle on
// them), nor does one whose handle the bridge would refuse (left out).
function senderOf(row: ChatDbRow): string | null {
  return row.isFromMe !== 0 || row.handle === null || senderLeftOut(row) ? null : storedHandle(row.handle);
}

// Whether this row's sender has a handle the bridge would refuse as stored, so it is left out (Q1).
function senderLeftOut({ isFromMe, handle }: ChatDbRow): boolean {
  return isFromMe === 0 && handle !== null && !isHandle(storedHandle(handle));
}

// Whether the bridge takes this handle (as stored: lowercasing can lengthen an email): non-empty and within its limit.
function isHandle(handle: string): boolean {
  return handle.length > 0 && handle.length <= MAX_HANDLE_LENGTH;
}

// The Contacts names, each cut to the bridge's limit and counted in these trims when cut (Q1).
function cutNames(names: ContactNames, trims: RowTrims): NameFor {
  return (handle) => cutName(names.nameFor(handle), trims);
}

// A name within the bridge's limit: one over it is cut to its first MAX_NAME_LENGTH UTF-16 code units (one fewer when
// the cut would split a surrogate pair) and counted.
function cutName(name: string | null, trims: RowTrims): string | null {
  if (name === null || name.length <= MAX_NAME_LENGTH) return name;
  trims.names += 1;
  return cutToLength(name, MAX_NAME_LENGTH);
}

// A handle as the cloud copy stores it: chat.db's handle.id, with an email (it holds an @) lowercased; phones as-is.
function storedHandle(handle: string): string {
  return handle.includes('@') ? handle.toLowerCase() : handle;
}

// The service a row is stored on: the message's own when it is one the cloud copy stores, else its chat's (or the
// other way round for the chat); undefined when neither is, and the row is skipped.
function storedService({ service, chatService }: ChatDbRow, chatFirst = false): SyncedMessage['service'] | undefined {
  const candidates = chatFirst ? [chatService, service] : [service, chatService];
  return candidates.find((candidate): candidate is SyncedMessage['service'] => candidate !== null && SERVICES.has(candidate));
}

/** Whether this row has its chat link (the only kind sent). */
export function isLinked<Row extends ChatDbRow>(row: Row): row is Row & LinkedRow {
  return row.chatId !== null && row.chatGuid !== null;
}

/**
 * The row with its stored services, or undefined for a row on no service the cloud copy stores (skipped) or one whose
 * own Messages ID or chat GUID the bridge would refuse as a document id (left out, F007: so it never stalls sync). With
 * its attachments as chat.db holds them and the captions made for them (F008; none when omitted, as for a change, which
 * carries no attachments).
 */
export function sentRow(row: LinkedRow, attachments: ChatDbAttachment[] = [], captions: ReadonlyMap<string, string> = NO_CAPTIONS): SentRow | undefined {
  const service = storedService(row);
  const chatStoredService = storedService(row, true);
  if (service === undefined || chatStoredService === undefined || !isDocumentId(row.guid) || !isDocumentId(row.chatGuid)) return undefined;
  const sent = { attachments: sentAttachments(attachments), captions };
  return { ...row, messageService: messageServiceOf(row, service), chatStoredService, ...messageText(row), ...replyLink(row), ...sent };
}

// A message's service: an SMS in a group chat or with an attachment is an MMS.
function messageServiceOf({ chatStyle, hasAttachments }: ChatDbRow, service: SyncedMessage['service']): SyncedMessage['service'] {
  return service === 'SMS' && (chatStyle === GROUP_STYLE || hasAttachments !== 0) ? 'MMS' : service;
}

// The message an inline reply answers, as stored (an empty one is none); one the bridge would refuse is withheld
// (null), so it never stalls sync.
function replyLink({ replyToGuid }: ChatDbRow): ReplyLink {
  if (!replyToGuid) return { storedReplyToGuid: null, replyWithheld: false };
  const replyWithheld = !isDocumentId(replyToGuid);
  return { storedReplyToGuid: replyWithheld ? null : replyToGuid, replyWithheld };
}

/**
 * The one place a row's body is read: the text column, or when that is empty the decoded attributedBody; null when
 * neither holds text. The sync derives a message's stored text from it, and the sender (send-core.ts) matches a sent row.
 */
export function rowBody({ text, attributedBody }: Pick<ChatDbRow, 'text' | 'attributedBody'>): string | null {
  return text || decodeAttributedBody(attributedBody);
}

// A message's stored text from its row's body (rowBody), with attachment placeholders removed and spaces kept; no text
// left is null (a photo, say). The text is withheld (null) when an attributedBody that should hold it does not decode,
// or when it is over the bridge's limit. An unsent message has none.
function messageText(row: ChatDbRow): MessageText {
  const unsentAt = unsentAtOf(row);
  if (unsentAt !== null) return { storedText: null, textWithheld: false, unsentAt };
  const raw = rowBody(row);
  const derived = raw?.replaceAll(ATTACHMENT_PLACEHOLDER, '') || null;
  const textWithheld = (raw === null && row.attributedBody !== null) || (derived?.length ?? 0) > MAX_TEXT_LENGTH;
  return { storedText: textWithheld ? null : derived, textWithheld, unsentAt };
}

// The one unsend rule (F006): a row is unsent when it has a retract time, or when it was edited and has no body left
// (its text and attributedBody NULL or empty), as this macOS writes an unsend. Its unsend time is the retract time,
// else the edit time; null when it is not unsent.
function unsentAtOf({ text, attributedBody, editedAt, retractedAt }: ChatDbRow): number | null {
  const emptied = !text && !attributedBody?.length;
  return retractedAt ?? (emptied ? editedAt : null);
}

// A group is named by its own name; a one-to-one chat by the other person's Contacts name; either cut to the bridge's
// limit. Its participants are chat.db's handles (as read, in handle order), as stored, that the bridge takes, up to its
// limit; the rest are left out and counted in these trims (Q1).
function syncedChat(row: SentRow, chatDbHandles: string[], nameFor: NameFor, trims: RowTrims): SyncedChat {
  const isGroup = row.chatStyle === GROUP_STYLE;
  const handles = chatDbHandles.map(storedHandle).filter(isHandle).slice(0, MAX_PARTICIPANTS);
  trims.participants += chatDbHandles.length - handles.length;
  const [onlyHandle] = handles;
  const displayName = isGroup ? cutName(row.chatName || null, trims) : onlyHandle === undefined ? null : nameFor(onlyHandle);
  return {
    chatGuid: row.chatGuid,
    service: row.chatStoredService,
    isGroup,
    displayName,
    participants: handles.map((handle) => ({ handle, name: nameFor(handle) })),
    participantHandles: handles,
    lastMessageAt: null,
  };
}
