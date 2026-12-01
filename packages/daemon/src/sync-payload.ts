// What live message sync (F005, sync.ts) sends for chat.db's rows: each row's stored services and text, and one sync
// call's input (sync.pushMessages) of messages and their chats, or (F006, sync-changes.ts) of updates to stored
// messages (edits and unsends), within the call body's byte limit. Nothing here logs.
import { MAX_TEXT_LENGTH } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedChat, SyncedMessage, SyncedUpdate } from '../../function/src/router.js';
import { decodeAttributedBody } from './attributed-body.js';
import type { ChatDb, ChatDbRow } from './chat-db.js';
import type { ContactNames } from './contacts.js';
import { isOneTimeCode } from './one-time-code.js';

/** A message row with its chat link (the only kind sent). */
export type LinkedRow = ChatDbRow & { chatId: number; chatGuid: string };
/**
 * A linked row with the service it is stored on, for the message and for its chat, and the text it is stored with and
 * whether that text was withheld (resolved once, as it is read).
 */
export type SentRow = LinkedRow & { messageService: SyncedMessage['service']; chatStoredService: SyncedChat['service'] } & MessageText;
/**
 * A message's stored text, whether the row held a text that is withheld (stored as null): unreadable or too long, and
 * when it was unsent (null when it wasn't).
 */
type MessageText = { storedText: string | null; textWithheld: boolean; unsentAt: number | null };
/**
 * The state a stored message has for its row (F006), as an insert or an update carries it: an unsent message's text,
 * isOtp and unsend time (retractedAt), or any other's text, isOtp and edit time.
 */
type StoredState = { text: string | null; isOtp: boolean; editedAt?: number; retractedAt?: number };
/** One item a call may carry: the bytes it adds to the call's body, and how it is put in the call once it fits. */
type CallItem = { bytes: number; add(): void };

// A call's body (its input as JSON, in UTF-8, as the app's tRPC client sends it) is at most 1 MiB.
const MAX_CALL_BODY_BYTES = 1_048_576;
// chat.style for a group chat.
const GROUP_STYLE = 43;
// The services the cloud copy stores, as chat.db names them; MMS is derived (an SMS in a group or with an attachment).
const SERVICES: ReadonlySet<string> = new Set<SyncedMessage['service']>(['iMessage', 'RCS', 'SMS']);
// The object-replacement character Messages puts in a message's text where an attachment goes.
const ATTACHMENT_PLACEHOLDER = '\uFFFC';

/**
 * One call: the first of these messages, in order, whose call body stays within the limit (always at least one), and
 * each of their chats, with the chat's newest sentAt in the call; namesUnknown when the Contacts couldn't be read, so
 * the bridge keeps the names it has. The body is counted as it grows (callBytesAdded).
 */
export function pushInput(rows: SentRow[], chatDb: ChatDb, names: ContactNames): PushMessagesInput {
  const input: PushMessagesInput = { messages: [], chats: [], ...(names.readable ? {} : { namesUnknown: true }) };
  const chats = new Map<string, SyncedChat>();
  fillCall(input, rows, (row) => {
    const message = syncedMessage(row, names);
    const known = chats.get(row.chatGuid);
    const chat = known ?? syncedChat(row, chatDb.participants(row.chatId).map(storedHandle), names);
    const add = (): void => {
      chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, row.sentAt ?? 0) || null;
      chats.set(row.chatGuid, chat);
      input.messages.push(message);
    };
    return { bytes: callBytesAdded(message, chat, known === undefined), add };
  });
  input.chats = [...chats.values()];
  return input;
}

/**
 * One call of updates (F006): the first of these, in order, whose call body stays within the limit (always at least
 * one).
 */
export function updatesInput(updates: SyncedUpdate[]): PushMessagesInput & { updates: SyncedUpdate[] } {
  const input = { messages: [], chats: [], updates: [] as SyncedUpdate[] };
  fillCall(input, updates, (update) => ({ bytes: jsonBytes(update) + 1, add: () => input.updates.push(update) }));
  return input;
}

/** The update a stored message gets for this row's current state (F006). */
export function syncedUpdate(row: SentRow): SyncedUpdate {
  return { messageGuid: row.guid, ...messageState(row, senderOf(row)) };
}

// The one place a stored message's state is derived from its row (F006): an unsent message has text null, isOtp false
// and retractedAt its unsend time, and no editedAt (the unsend's edit time is not an edit, so an editedAt stored for an
// earlier edit stays); any other has its text, isOtp and edit time when edited, and no retractedAt (so neither stored
// time is ever cleared; an insert stores the missing ones as null).
function messageState(row: SentRow, senderHandle: string | null): StoredState {
  if (row.unsentAt !== null) return { text: null, isOtp: false, retractedAt: row.unsentAt };
  const text = row.storedText;
  const state = { text, isOtp: isOneTimeCode({ senderHandle, text }) };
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

// The bytes a message adds to a call's body, and its chat's when new to the call (at its longest lastMessageAt), with
// commas.
function callBytesAdded(message: SyncedMessage, chat: SyncedChat, newChat: boolean): number {
  return jsonBytes(message) + 1 + (newChat ? jsonBytes({ ...chat, lastMessageAt: Number.MAX_SAFE_INTEGER }) + 1 : 0);
}

// The size in bytes of this value as JSON in UTF-8.
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function syncedMessage(row: SentRow, names: ContactNames): SyncedMessage {
  const senderHandle = senderOf(row);
  return {
    messageGuid: row.guid,
    chatGuid: row.chatGuid,
    rowid: row.rowid,
    isFromMe: row.isFromMe !== 0,
    senderHandle,
    senderName: senderHandle === null ? null : names.nameFor(senderHandle),
    service: row.messageService,
    ...messageState(row, senderHandle),
    sentAt: row.sentAt,
    deliveredAt: row.deliveredAt,
    readAt: row.readAt,
    error: row.error,
  };
}

// The message's sender as stored: the owner's own messages carry none (Messages still sets the other person's handle on
// them).
function senderOf({ isFromMe, handle }: ChatDbRow): string | null {
  return isFromMe !== 0 || handle === null ? null : storedHandle(handle);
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
 * The row with its stored services, or undefined for a row on no service the cloud copy stores (skipped). A message's
 * service: an SMS in a group chat or with an attachment is an MMS.
 */
export function sentRow(row: LinkedRow): SentRow | undefined {
  const service = storedService(row);
  const chatStoredService = storedService(row, true);
  if (service === undefined || chatStoredService === undefined) return undefined;
  const isMms = service === 'SMS' && (row.chatStyle === GROUP_STYLE || row.hasAttachments !== 0);
  return { ...row, messageService: isMms ? 'MMS' : service, chatStoredService, ...messageText(row) };
}

// The one place a message's text is derived from its row: the text column, or when that is empty the decoded
// attributedBody, with attachment placeholders removed and spaces kept; no text left is null (a photo, say). The text
// is withheld (null) when an attributedBody that should hold it does not decode, or when it is over the bridge's limit.
// An unsent message has none.
function messageText(row: ChatDbRow): MessageText {
  const unsentAt = unsentAtOf(row);
  if (unsentAt !== null) return { storedText: null, textWithheld: false, unsentAt };
  const { text, attributedBody } = row;
  const raw = text || decodeAttributedBody(attributedBody);
  const derived = raw?.replaceAll(ATTACHMENT_PLACEHOLDER, '') || null;
  const textWithheld = (raw === null && attributedBody !== null) || (derived?.length ?? 0) > MAX_TEXT_LENGTH;
  return { storedText: textWithheld ? null : derived, textWithheld, unsentAt };
}

// The one unsend rule (F006): a row is unsent when it has a retract time, or when it was edited and has no body left
// (its text and attributedBody NULL or empty), as this macOS writes an unsend. Its unsend time is the retract time, else
// the edit time; null when it is not unsent.
function unsentAtOf({ text, attributedBody, editedAt, retractedAt }: ChatDbRow): number | null {
  const emptied = !text && !attributedBody?.length;
  return retractedAt ?? (emptied ? editedAt : null);
}

// A group is named by its own name; a one-to-one chat by the other person's Contacts name.
function syncedChat(row: SentRow, handles: string[], names: ContactNames): SyncedChat {
  const isGroup = row.chatStyle === GROUP_STYLE;
  const [onlyHandle] = handles;
  const displayName = isGroup ? row.chatName || null : onlyHandle === undefined ? null : names.nameFor(onlyHandle);
  return {
    chatGuid: row.chatGuid,
    service: row.chatStoredService,
    isGroup,
    displayName,
    participants: handles.map((handle) => ({ handle, name: names.nameFor(handle) })),
    participantHandles: handles,
    lastMessageAt: null,
  };
}
