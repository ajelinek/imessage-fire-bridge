// Builds sync.pushMessages calls from chat.db rows: messages, chats, reactions and updates, within the body byte limit
// and the bridge's limits (anything it would refuse is left out, cut or nulled and counted, so nothing stalls sync).
// Attachments never carry a file's path. Nothing here logs.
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
  REACTION_TYPES,
  textWithCaptions,
} from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedAttachment, SyncedChat, SyncedMessage, SyncedReaction, SyncedUpdate } from '../../function/src/router.js';
import { decodeAttributedBody } from './attributed-body.js';
import type { ChatDb, ChatDbAttachment, ChatDbRow } from './chat-db.js';
import type { ContactNames } from './contacts.js';
import { isOneTimeCode } from './one-time-code.js';

/** A message row with its chat link (the only kind sent). */
export type LinkedRow = ChatDbRow & { chatId: number; chatGuid: string };
/** A linked row resolved once, as read: stored services, text, reply link, and the attachments it is sent with. */
export type SentRow = LinkedRow & { messageService: SyncedMessage['service']; chatStoredService: SyncedChat['service'] } & MessageText & ReplyLink & SentAttachments;
/** Captions are keyed by Messages attachment ID. */
type SentAttachments = { attachments: ChatDbAttachment[]; captions: ReadonlyMap<string, string> };
export type ReactionRow = ChatDbRow & { reaction: SyncedReaction };
/** `textWithheld`: the row held text stored as null because it was unreadable or too long. */
type MessageText = { storedText: string | null; textWithheld: boolean; unsentAt: number | null };
/** `replyWithheld`: the row named a reply target the bridge would refuse, stored as null. */
type ReplyLink = { storedReplyToGuid: string | null; replyWithheld: boolean };
/** Unsent messages carry retractedAt and no editedAt; others carry editedAt when edited. */
type StoredState = { text: string | null; isOtp: boolean; editedAt?: number; retractedAt?: number; deliveredAt?: number; readAt?: number };
type CallItem = { bytes: number; add(): void };
/** What one message (and its chat, when the call carries it) left out or cut to the bridge's insert limits. */
export type RowTrims = { rowid: number; handles: number; names: number; participants: number };
type PushCall = { input: PushMessagesInput; trims: RowTrims[] };
/** A Contacts name for a handle, cut to the bridge's limit. */
type NameFor = (handle: string) => string | null;

// A call's body (its input as UTF-8 JSON, as the tRPC client sends it) is at most 1 MiB.
const MAX_CALL_BODY_BYTES = 1_048_576;
// chat.style for a group chat.
const GROUP_STYLE = 43;
// The services the cloud copy stores, as chat.db names them; MMS is derived (an SMS in a group or with an attachment).
const SERVICES: ReadonlySet<string> = new Set<SyncedMessage['service']>(['iMessage', 'RCS', 'SMS']);
const NO_CAPTIONS: ReadonlyMap<string, string> = new Map();
// The object-replacement character Messages puts in a message's text where an attachment goes.
const ATTACHMENT_PLACEHOLDER = '\uFFFC';
// Tapbacks are 2000 (love) to 2006 (emoji) in REACTION_TYPES's order; taking one back adds 1000.
const FIRST_TAPBACK = 2000;
const REMOVED_TAPBACK = 1000;
// A tapback's target ID may carry a part prefix ("p:<n>/") or "bp:"; the message is stored as a whole.
const TARGET_PREFIX = /^(?:p:\d+\/|bp:)/;

/**
 * The leading messages and reactions that fit the body limit (always at least one), with their chats. namesUnknown
 * when Contacts couldn't be read, so the bridge keeps the names it has.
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

/** A tapback or its removal; any other attached row is skipped. */
export function isTapback({ associatedMessageType }: ChatDbRow): boolean {
  return tapbackKind(associatedMessageType) !== undefined;
}

function tapbackKind(associatedMessageType: number): Pick<SyncedReaction, 'type' | 'removed'> | undefined {
  const removed = associatedMessageType >= FIRST_TAPBACK + REMOVED_TAPBACK;
  const type = REACTION_TYPES[associatedMessageType - FIRST_TAPBACK - (removed ? REMOVED_TAPBACK : 0)];
  if (type === undefined) return undefined;
  return removed ? { type, removed: true } : { type };
}

/**
 * A reaction needs no chat link or stored service. Undefined for a non-tapback, one with no sent time, or one beyond
 * the bridge's limits (dropped, so the call is never refused).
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

function withinLimits({ messageGuid, from, emoji }: SyncedReaction): boolean {
  const emojiTaken = emoji === undefined || (emoji.length > 0 && emoji.length <= MAX_EMOJI_LENGTH);
  return isDocumentId(messageGuid) && isHandle(from) && emojiTaken;
}

/** The leading updates that fit the body limit (always at least one). */
export function updatesInput(updates: SyncedUpdate[]): PushMessagesInput & { updates: SyncedUpdate[] } {
  const input = { messages: [], chats: [], updates: [] as SyncedUpdate[] };
  fillCall(input, updates, (update) => listItem(input.updates, update));
  return input;
}

export function syncedUpdate(row: SentRow): SyncedUpdate {
  return { messageGuid: row.guid, ...messageState(row, senderOf(row)) };
}

// The one place a stored message's state is derived. An unsend sends no editedAt, so an earlier edit's stays; receipt
// times are sent only when set, so none is ever cleared. isOtp is judged over the text with captions; an update has
// none, so the bridge keeps a captioned message's flag.
function messageState(row: SentRow, senderHandle: string | null): StoredState {
  const { deliveredAt, readAt } = row;
  const receipts = { ...(deliveredAt === null ? {} : { deliveredAt }), ...(readAt === null ? {} : { readAt }) };
  if (row.unsentAt !== null) return { text: null, isOtp: false, retractedAt: row.unsentAt, ...receipts };
  const text = row.storedText;
  const withCaptions = textWithCaptions(text, syncedAttachments(row));
  const state = { text, isOtp: isOneTimeCode({ senderHandle, text: withCaptions }), ...receipts };
  return row.editedAt === null ? state : { ...state, editedAt: row.editedAt };
}

// Adds items in order while the body stays within the limit; the first always goes in.
function fillCall<T>(input: PushMessagesInput, items: T[], item: (value: T) => CallItem): void {
  let bytes = jsonBytes(input);
  for (const [index, value] of items.entries()) {
    const { bytes: added, add } = item(value);
    if (index > 0 && bytes + added > MAX_CALL_BODY_BYTES) return;
    bytes += added;
    add();
  }
}

// +1 for the comma.
function listItem<T>(list: T[], value: T): CallItem {
  return { bytes: jsonBytes(value) + 1, add: () => list.push(value) };
}

// A new chat is counted at its longest lastMessageAt, since later messages in the call may raise it.
function callBytesAdded(message: SyncedMessage, chat: SyncedChat, newChat: boolean): number {
  return jsonBytes(message) + 1 + (newChat ? jsonBytes({ ...chat, lastMessageAt: Number.MAX_SAFE_INTEGER }) + 1 : 0);
}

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

function syncedAttachments(row: SentRow): SyncedAttachment[] {
  return row.attachments.map((attachment) => syncedAttachment(attachment, row.captions));
}

// The name is cut to the bridge's limit; a MIME type over its limit is sent as null.
function syncedAttachment({ guid, name, mimeType }: ChatDbAttachment, captions: ReadonlyMap<string, string>): SyncedAttachment {
  const caption = captions.get(guid);
  const storedMimeType = mimeType !== null && mimeType.length <= MAX_MIME_TYPE_LENGTH ? mimeType : null;
  return { guid, name: name === null ? null : cutToLength(name, MAX_NAME_LENGTH), mimeType: storedMimeType, ...(caption === undefined ? {} : { caption }) };
}

/** The attachments to caption: those sent that have a file; none for an unsent message. */
export function captionedAttachments(row: ChatDbRow, attachments: ChatDbAttachment[]): ChatDbAttachment[] {
  return unsentAtOf(row) === null ? sentAttachments(attachments).filter(({ path }) => path !== null) : [];
}

// Those whose Messages attachment ID the bridge takes, up to its per-message limit.
function sentAttachments(attachments: ChatDbAttachment[]): ChatDbAttachment[] {
  return attachments.filter(({ guid }) => isDocumentId(guid)).slice(0, MAX_ATTACHMENTS_PER_MESSAGE);
}

// The owner's own messages carry no sender (Messages still sets the other person's handle on them), nor does one whose
// handle the bridge would refuse.
function senderOf(row: ChatDbRow): string | null {
  return row.isFromMe !== 0 || row.handle === null || senderLeftOut(row) ? null : storedHandle(row.handle);
}

function senderLeftOut({ isFromMe, handle }: ChatDbRow): boolean {
  return isFromMe === 0 && handle !== null && !isHandle(storedHandle(handle));
}

// Check the stored form: lowercasing can lengthen an email.
function isHandle(handle: string): boolean {
  return handle.length > 0 && handle.length <= MAX_HANDLE_LENGTH;
}

function cutNames(names: ContactNames, trims: RowTrims): NameFor {
  return (handle) => cutName(names.nameFor(handle), trims);
}

// Cut in UTF-16 code units without splitting a surrogate pair, and counted.
function cutName(name: string | null, trims: RowTrims): string | null {
  if (name === null || name.length <= MAX_NAME_LENGTH) return name;
  trims.names += 1;
  return cutToLength(name, MAX_NAME_LENGTH);
}

// Emails are lowercased; phones stay as-is.
function storedHandle(handle: string): string {
  return handle.includes('@') ? handle.toLowerCase() : handle;
}

// The message's own service when the cloud copy stores it, else its chat's (reversed for the chat); undefined: skipped.
function storedService({ service, chatService }: ChatDbRow, chatFirst = false): SyncedMessage['service'] | undefined {
  const candidates = chatFirst ? [chatService, service] : [service, chatService];
  return candidates.find((candidate): candidate is SyncedMessage['service'] => candidate !== null && SERVICES.has(candidate));
}

/** Only rows with a chat link are sent. */
export function isLinked<Row extends ChatDbRow>(row: Row): row is Row & LinkedRow {
  return row.chatId !== null && row.chatGuid !== null;
}

/**
 * Undefined for a row on no stored service, or whose Messages ID or chat GUID the bridge would refuse (left out so it
 * never stalls sync). A change omits attachments and captions.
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

// A reply target the bridge would refuse is withheld (null), so it never stalls sync.
function replyLink({ replyToGuid }: ChatDbRow): ReplyLink {
  if (!replyToGuid) return { storedReplyToGuid: null, replyWithheld: false };
  const replyWithheld = !isDocumentId(replyToGuid);
  return { storedReplyToGuid: replyWithheld ? null : replyToGuid, replyWithheld };
}

/** The one place a row's body is read: the text column, else the decoded attributedBody. Sync and send both use it. */
export function rowBody({ text, attributedBody }: Pick<ChatDbRow, 'text' | 'attributedBody'>): string | null {
  return text || decodeAttributedBody(attributedBody);
}

// Attachment placeholders removed, spaces kept. Withheld (null) when an attributedBody fails to decode or the text is
// over the bridge's limit.
function messageText(row: ChatDbRow): MessageText {
  const unsentAt = unsentAtOf(row);
  if (unsentAt !== null) return { storedText: null, textWithheld: false, unsentAt };
  const raw = rowBody(row);
  const derived = raw?.replaceAll(ATTACHMENT_PLACEHOLDER, '') || null;
  const textWithheld = (raw === null && row.attributedBody !== null) || (derived?.length ?? 0) > MAX_TEXT_LENGTH;
  return { storedText: textWithheld ? null : derived, textWithheld, unsentAt };
}

// The one unsend rule: a retract time, or an edit that left no body (as this macOS writes an unsend). Its time is the
// retract time, else the edit time.
function unsentAtOf({ text, attributedBody, editedAt, retractedAt }: ChatDbRow): number | null {
  const emptied = !text && !attributedBody?.length;
  return retractedAt ?? (emptied ? editedAt : null);
}

// A group uses its own name, a one-to-one chat the other person's Contacts name. Participants the bridge would refuse
// or past its limit are left out and counted.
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
