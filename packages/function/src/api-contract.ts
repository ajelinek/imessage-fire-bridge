// The API contract the Mac app and the bridge share. A dependency-free leaf module: the daemon compiles it into its own
// build, so it must import nothing. Bump API_VERSION on any change to a shared call; both sides must run the same one.
export const API_VERSION = 19;
// The header a tRPC call (/trpc) carries the app's API version in: its body is the procedure's input.
export const API_VERSION_HEADER = 'x-bridge-api-version';
// How the bridge refuses an app call (/firebase-token, /trpc) on another API version, so the app can recognize it.
export const INCOMPATIBLE_API_VERSION_STATUS = 409;
export const INCOMPATIBLE_API_VERSION_ERROR = 'incompatible_api_version';
// The longest message text the bridge stores, in UTF-16 code units (String.length); the app stores a longer one with
// text null.
export const MAX_TEXT_LENGTH = 100_000;
// The longest Messages ID (a document id) in UTF-8 bytes, Firestore's own limit, and the longest handle and tapback emoji
// in UTF-16 code units. The app leaves out whatever is beyond these rather than send it.
export const MAX_DOCUMENT_ID_LENGTH = 1_500;
export const MAX_HANDLE_LENGTH = 320;
export const MAX_EMOJI_LENGTH = 32;

const UTF8 = new TextEncoder();

/** Whether this is a valid document id (Messages ID or chat GUID), checked on both sides: non-empty, within the byte limit, no "/". */
export function isDocumentId(id: string): boolean {
  return id.length > 0 && UTF8.encode(id).length <= MAX_DOCUMENT_ID_LENGTH && !id.includes('/');
}
// The longest chat or Contacts name, in UTF-16 code units, and the most participants a chat carries (far above any group's
// size); the app cuts a longer name and keeps a chat's first participants.
export const MAX_NAME_LENGTH = 1_000;
export const MAX_PARTICIPANTS = 200;
// One call carries at most this many messages and chats, so its batch stays under 400 writes.
export const MAX_MESSAGES_PER_CALL = 200;
// Attachment limits, in UTF-16 code units; the app leaves out extra attachments, nulls a longer MIME type and cuts a
// longer caption.
export const MAX_ATTACHMENTS_PER_MESSAGE = 100;
export const MAX_MIME_TYPE_LENGTH = 255;
export const MAX_CAPTION_LENGTH = 4_000;
// What starts each caption's line in a captioned message's stored text.
const CAPTION_LINE_PREFIX = '[Attachment] ';

/** The first `max` UTF-16 code units of this text, one fewer when the cut would split a surrogate pair. */
export function cutToLength(text: string, max: number): string {
  if (text.length <= max) return text;
  const unit = text.charCodeAt(max - 1);
  return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? max - 1 : max);
}

/**
 * The text a message is stored with, the one source of the caption format: the body, then a "[Attachment] <caption>" line
 * per caption, cut to MAX_TEXT_LENGTH (the body is already within it, so only captions are ever cut).
 */
export function textWithCaptions(body: string | null, attachments: readonly { caption?: string }[] = []): string | null {
  const lines = attachments.flatMap(({ caption }) => (caption ? [`${CAPTION_LINE_PREFIX}${caption}`] : []));
  if (lines.length === 0) return body;
  return cutToLength([...(body ? [body] : []), ...lines].join('\n'), MAX_TEXT_LENGTH);
}

export const MAX_SEND_TEXT_LENGTH = MAX_TEXT_LENGTH;
/** Where a send request is. unconfirmed: it may have gone out but no sent row confirms it, so it is never sent again. */
export type OutboxStatus = 'scheduled' | 'queued' | 'claimed' | 'sending' | 'retry_wait' | 'sent' | 'delivered' | 'failed' | 'unconfirmed' | 'cancelled';
/** The statuses of a request still open: the Mac may yet send it. */
export const OPEN_STATUSES = ['scheduled', 'queued', 'claimed', 'sending', 'retry_wait'] as const satisfies readonly OutboxStatus[];
export type OpenStatus = (typeof OPEN_STATUSES)[number];
/** A tapback's types, in chat.db's associated_message_type order (2000 love … 2006 emoji). */
export const REACTION_TYPES = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'] as const;
/**
 * Default seconds a claimed or sending request stays the Mac app's before it may be recovered: past the Mac app's 60 s
 * wait for a sent row, plus some clock skew.
 */
export const DEFAULT_CLAIM_LEASE_SECONDS = 120;
/** The Messages account an attempt sends through: iMessage, or SMS once a phone number's iMessage attempts failed. */
export type SendService = 'iMessage' | 'SMS';
/** Who a send goes to: an existing chat by its GUID, a phone number (E.164) or email handle, or no one valid. */
export type Recipient = { kind: 'chat'; chatGuid: string } | { kind: 'handle'; handle: string } | { kind: 'invalid' };

/**
 * Regions a phone number typed without its country code may be read in: ISO code, calling code, and the trunk prefix
 * E.164 drops ('' where none is, e.g. IT keeps its leading 0; North America is read by its own rule).
 */
export const PHONE_REGIONS = [
  { code: 'US', callingCode: '1', trunkPrefix: '1' },
  { code: 'CA', callingCode: '1', trunkPrefix: '1' },
  { code: 'GB', callingCode: '44', trunkPrefix: '0' },
  { code: 'IE', callingCode: '353', trunkPrefix: '0' },
  { code: 'AU', callingCode: '61', trunkPrefix: '0' },
  { code: 'NZ', callingCode: '64', trunkPrefix: '0' },
  { code: 'DE', callingCode: '49', trunkPrefix: '0' },
  { code: 'FR', callingCode: '33', trunkPrefix: '0' },
  { code: 'ES', callingCode: '34', trunkPrefix: '' },
  { code: 'IT', callingCode: '39', trunkPrefix: '' },
  { code: 'NL', callingCode: '31', trunkPrefix: '0' },
  { code: 'BE', callingCode: '32', trunkPrefix: '0' },
  { code: 'CH', callingCode: '41', trunkPrefix: '0' },
  { code: 'AT', callingCode: '43', trunkPrefix: '0' },
  { code: 'SE', callingCode: '46', trunkPrefix: '0' },
  { code: 'NO', callingCode: '47', trunkPrefix: '' },
  { code: 'DK', callingCode: '45', trunkPrefix: '' },
  { code: 'FI', callingCode: '358', trunkPrefix: '0' },
  { code: 'PT', callingCode: '351', trunkPrefix: '' },
  { code: 'MX', callingCode: '52', trunkPrefix: '' },
  { code: 'BR', callingCode: '55', trunkPrefix: '0' },
  { code: 'IN', callingCode: '91', trunkPrefix: '0' },
  { code: 'JP', callingCode: '81', trunkPrefix: '0' },
  { code: 'SG', callingCode: '65', trunkPrefix: '' },
  { code: 'ZA', callingCode: '27', trunkPrefix: '0' },
] as const;
export type PhoneRegion = (typeof PHONE_REGIONS)[number]['code'];

export function isPhoneRegion(value: unknown): value is PhoneRegion {
  return PHONE_REGIONS.some(({ code }) => code === value);
}

const CHAT_GUID = /^(iMessage|SMS|RCS|any);[-+];.+/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE_PUNCTUATION = /[\s\-.()]/g;
const INTERNATIONAL_PHONE = /^\+\d{8,15}$/;
const US_PHONE = /^1?\d{10}$/;
// North America's calling code, whose numbers keep their own rule, and the "00" prefix that stands for "+".
const NANP_CALLING_CODE = '1';
const INTERNATIONAL_PREFIX = '00';

/**
 * The recipient a send's `to` names: a chat GUID as is; an email trimmed and lowercased; a phone number as E.164, read in
 * `region` when it has no country code ("00" counts as "+"). Anything else is invalid.
 */
export function normalizeRecipient(to: string, region: PhoneRegion = 'US'): Recipient {
  const trimmed = to.trim();
  if (CHAT_GUID.test(trimmed)) return isDocumentId(trimmed) ? { kind: 'chat', chatGuid: trimmed } : { kind: 'invalid' };
  if (trimmed.includes('@')) {
    const email = trimmed.toLowerCase();
    return EMAIL.test(email) && email.length <= MAX_HANDLE_LENGTH ? { kind: 'handle', handle: email } : { kind: 'invalid' };
  }
  const handle = phoneHandle(trimmed.replace(PHONE_PUNCTUATION, ''), region);
  return handle === undefined ? { kind: 'invalid' } : { kind: 'handle', handle };
}

// A phone number's E.164 form (its punctuation stripped), read in this region; undefined when it is none.
function phoneHandle(digits: string, region: PhoneRegion): string | undefined {
  if (INTERNATIONAL_PHONE.test(digits)) return digits;
  const { callingCode, trunkPrefix } = PHONE_REGIONS.find(({ code }) => code === region) ?? PHONE_REGIONS[0];
  if (callingCode === NANP_CALLING_CODE && US_PHONE.test(digits)) return `+${digits.length === 10 ? '1' : ''}${digits}`;
  const e164 = internationalForm(digits, callingCode, trunkPrefix);
  return e164 !== undefined && INTERNATIONAL_PHONE.test(e164) ? e164 : undefined;
}

// The number as "+" and digits: "00" read as "+"; outside North America, the region's calling code before the national
// number without its trunk prefix; undefined for a North American number that is neither.
function internationalForm(digits: string, callingCode: string, trunkPrefix: string): string | undefined {
  if (digits.startsWith(INTERNATIONAL_PREFIX)) return `+${digits.slice(INTERNATIONAL_PREFIX.length)}`;
  if (callingCode === NANP_CALLING_CODE) return undefined;
  const national = trunkPrefix !== '' && digits.startsWith(trunkPrefix) ? digits.slice(trunkPrefix.length) : digits;
  return `+${callingCode}${national}`;
}

// How many trailing digits identify a number written without its country code.
const LOCAL_MATCH_DIGITS = 10;

/**
 * The one home of the trusted-person match rule. Emails match case-folded. Two numbers that both start with "+" match
 * only when all their digits agree; when either is written locally, their last 10 digits must. A handle with neither
 * "@" nor a digit matches nothing.
 */
export function handlesMatch(a: string, b: string): boolean {
  const [first, second] = [a.trim(), b.trim()];
  if (first.includes('@') || second.includes('@')) return first.toLowerCase() === second.toLowerCase();
  const [firstDigits, secondDigits] = [first.replace(/\D/g, ''), second.replace(/\D/g, '')];
  if (firstDigits === '' || secondDigits === '') return false;
  if (first.startsWith('+') && second.startsWith('+')) return firstDigits === secondDigits;
  return firstDigits.slice(-LOCAL_MATCH_DIGITS) === secondDigits.slice(-LOCAL_MATCH_DIGITS);
}

/** A send's text as both sides hash it and the Mac app types it: NFC, CRLF and CR as LF, trailing white space trimmed. */
export function normalizedSendText(text: string): string {
  return text.normalize('NFC').replace(/\r\n?/g, '\n').trimEnd();
}

/** The lowercase hex SHA-256 of this text's normalized UTF-8 bytes: what the bridge stores and the Mac app matches its sent row by. */
export async function textHash(text: string): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', UTF8.encode(normalizedSendText(text))));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Whether an app on `appVersion` can talk to a bridge on `bridgeVersion`, and if not, which side to update. */
export type ApiVersionVerdict = 'compatible' | 'update-app' | 'redeploy-bridge';

export function compareApiVersions(appVersion: number, bridgeVersion: number): ApiVersionVerdict {
  if (appVersion === bridgeVersion) return 'compatible';
  return appVersion < bridgeVersion ? 'update-app' : 'redeploy-bridge';
}

/** One app the owner has connected, as apps.list lists it: times are epoch milliseconds. */
export type ConnectedApp = {
  /** The app's opaque record id: the 64-hex SHA-256 of its client_id. */
  id: string;
  name: string | null;
  lastUsedAt: number;
  connectedAt: number;
  /** Whether this is the app that asked for the list. */
  isThisCaller: boolean;
};
