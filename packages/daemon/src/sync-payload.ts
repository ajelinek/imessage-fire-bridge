// What live message sync (F005, sync.ts) sends for chat.db's rows: each row's stored services and text, and one sync
// call's input (sync.pushMessages) of messages and their chats, within the call body's byte limit. Nothing here logs.
import { MAX_TEXT_LENGTH } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedChat, SyncedMessage } from '../../function/src/router.js';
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
 * A message's stored text, and whether the row held a text that is withheld (stored as null): unreadable or too long.
 */
type MessageText = { storedText: string | null; textWithheld: boolean };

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
  let bytes = jsonBytes(input);
  for (const row of rows) {
    const message = syncedMessage(row, names);
    const known = chats.get(row.chatGuid);
    const chat = known ?? syncedChat(row, chatDb.participants(row.chatId).map(storedHandle), names);
    const added = callBytesAdded(message, chat, known === undefined);
    if (input.messages.length > 0 && bytes + added > MAX_CALL_BODY_BYTES) break;
    bytes += added;
    chat.lastMessageAt = Math.max(chat.lastMessageAt ?? 0, row.sentAt ?? 0) || null;
    chats.set(row.chatGuid, chat);
    input.messages.push(message);
  }
  input.chats = [...chats.values()];
  return input;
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

// The owner's own messages carry no sender: Messages still sets the other person's handle on them.
function syncedMessage(row: SentRow, names: ContactNames): SyncedMessage {
  const isFromMe = row.isFromMe !== 0;
  const senderHandle = isFromMe || row.handle === null ? null : storedHandle(row.handle);
  const text = row.storedText;
  return {
    messageGuid: row.guid,
    chatGuid: row.chatGuid,
    rowid: row.rowid,
    isFromMe,
    senderHandle,
    senderName: senderHandle === null ? null : names.nameFor(senderHandle),
    service: row.messageService,
    text,
    isOtp: isOneTimeCode({ senderHandle, text }),
    sentAt: row.sentAt,
    deliveredAt: row.deliveredAt,
    readAt: row.readAt,
    error: row.error,
  };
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
function messageText({ text, attributedBody }: ChatDbRow): MessageText {
  const raw = text || decodeAttributedBody(attributedBody);
  const derived = raw?.replaceAll(ATTACHMENT_PLACEHOLDER, '') || null;
  const textWithheld = (raw === null && attributedBody !== null) || (derived?.length ?? 0) > MAX_TEXT_LENGTH;
  return { storedText: textWithheld ? null : derived, textWithheld };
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
