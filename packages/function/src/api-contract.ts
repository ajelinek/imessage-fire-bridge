// The API contract the Mac app and the bridge share (D04 versioning). A dependency-free leaf module: the
// daemon compiles it into its own build, so it must import nothing. The REST calls and /trpc share the check. F008
// (API 5) adds a message's attachments, with their limits, and the one caption format (textWithCaptions) the bridge
// stores a captioned message's text in. F012 (API 6) adds the outbox: a send's recipient rule (normalizeRecipient), the
// text hash the Mac app matches its sent chat.db row with (textHash), and the outbox procedures the Mac app calls. F013
// (API 7) retries: a claim answers which service its attempt goes through (SendService) and its attempt number, and an
// attempt may be recorded as RCS. F014 (API 8): a claim also answers the method of the request's previous attempt
// (lastMethod), so the Mac app can open a new conversation for a handle whose participant send failed. F015 (API 9):
// crash-safe sending: markSending takes the attempt's method and the Mac app's start time, and the Mac app recovers a
// claimed or sending request whose lease has ended (outbox.recover) with what it found in chat.db and the status it
// found it for. F016 (API 10): scheduled sends: outbox.create takes a sendAt (a local date-time) and timezone, and stores a
// request still ahead as scheduled, which a claim takes once its sendAt has come; the Mac app keeps the owner's time zone
// in step (settings.setOwnerTimezone). F017 (API 11): pending sends: outbox.listPending lists the open requests with their
// text, outbox.edit changes a scheduled or queued request's text, recipient or time, and outbox.cancel cancels a
// scheduled, queued or retry_wait one (the cancelled status); a change its status does not allow is refused with a reason.
// F021 (API 12): outbox.history: the send history, newest first, with each request's requesting app and attempts.
// F025 (API 13): the owner's settings (settings.get and settings.update, the Mac app's only), and the recipient rule reads
// a phone number typed without a country code in the owner's default phone region (PHONE_REGIONS).
// F018 (API 14): trusted people: the trusted namespace lists the owner's trusted people to any client and takes adds,
// updates and removes from the Mac app only; every message a read returns says whether its sender is on the list, matched
// by handleMatchKey (a phone number's last 10 digits, an email case-folded).
// F019 (API 15): pause all sends: settings.sendsPaused reads whether every send is paused, settings.setSendsPaused (the
// Mac app's only) pauses or resumes, and a claim of a due request answers { claimed: false, paused: true } while paused.
// Hardening (API 16): outbox.listPending and outbox.edit answer each request's requesting app (requestedBy, as
// outbox.history does) instead of its raw client_id. API 17: the unconfirmed status and recordAttempt outcome, and
// textHash hashes the normalized text. API 18: outbox.create requires askedBy (the owner, or a trusted person's message
// the bridge checks), which status and history answer; a read message's trust (owner, trusted or untrusted) replaces
// senderTrusted; a client that is not the Mac app edits or cancels only the requests it created.
export const API_VERSION = 18;
// The header a tRPC call (/trpc) carries the app's API version in: its body is the procedure's input.
export const API_VERSION_HEADER = 'x-bridge-api-version';
// How the bridge refuses an app call (/firebase-token, /trpc) whose API
// version is not the bridge's, and the app recognizes it.
export const INCOMPATIBLE_API_VERSION_STATUS = 409;
export const INCOMPATIBLE_API_VERSION_ERROR = 'incompatible_api_version';
// The longest message text the bridge stores, in UTF-16 code units (String.length); the app stores a longer one with
// text null.
export const MAX_TEXT_LENGTH = 100_000;
// The longest Messages ID (a document id) the bridge accepts, in UTF-8 bytes (Firestore's own limit on a document id,
// counted by isDocumentId), and the longest handle and tapback emoji (F006), in UTF-16 code units; the app drops a
// tapback beyond these limits rather than send it, withholds an inline reply's link beyond the ID limit, leaves out a
// message whose own Messages ID is beyond it (F007), and leaves out a sender handle or chat participant beyond the
// handle limit (Q1).
export const MAX_DOCUMENT_ID_LENGTH = 1_500;
export const MAX_HANDLE_LENGTH = 320;
export const MAX_EMOJI_LENGTH = 32;

const UTF8 = new TextEncoder();

/**
 * Whether the bridge takes this as a document id (a Messages ID or chat GUID), as the bridge checks a call's input and
 * the app checks before sending: non-empty, at most MAX_DOCUMENT_ID_LENGTH bytes in UTF-8, and no "/".
 */
export function isDocumentId(id: string): boolean {
  return id.length > 0 && UTF8.encode(id).length <= MAX_DOCUMENT_ID_LENGTH && !id.includes('/');
}
// The longest name (a chat's displayName, a sender's or participant's Contacts name) the bridge accepts, in UTF-16 code
// units, and the most participants a chat carries (far above any group chat's member count); the app cuts a longer
// name and keeps a chat's first participants (Q1).
export const MAX_NAME_LENGTH = 1_000;
export const MAX_PARTICIPANTS = 200;
// One call carries at most this many messages and chats (D02: chunks of up to 200), so its batch stays under 400
// writes.
export const MAX_MESSAGES_PER_CALL = 200;
// A message carries at most this many attachments, each a MIME type of at most MAX_MIME_TYPE_LENGTH and a caption of at
// most MAX_CAPTION_LENGTH, in UTF-16 code units (F008); the app leaves out the rest, a longer MIME type (null) and cuts
// a longer caption.
export const MAX_ATTACHMENTS_PER_MESSAGE = 100;
export const MAX_MIME_TYPE_LENGTH = 255;
export const MAX_CAPTION_LENGTH = 4_000;
// What starts each caption's line in a captioned message's stored text (F008).
const CAPTION_LINE_PREFIX = '[Attachment] ';

/**
 * The first `max` UTF-16 code units of this text (one fewer when the cut would split a surrogate pair); a text within
 * the limit as it is.
 */
export function cutToLength(text: string, max: number): string {
  if (text.length <= max) return text;
  const unit = text.charCodeAt(max - 1);
  return text.slice(0, unit >= 0xd800 && unit <= 0xdbff ? max - 1 : max);
}

/**
 * The text a message is stored with (F008), the one source of the caption format: its body, then each attachment's
 * caption on its own line as "[Attachment] <caption>", joined by "\n" (only the captions with no body; the body as it
 * is with no caption), cut to MAX_TEXT_LENGTH: the body is within it, so only captions are ever cut.
 */
export function textWithCaptions(body: string | null, attachments: readonly { caption?: string }[] = []): string | null {
  const lines = attachments.flatMap(({ caption }) => (caption ? [`${CAPTION_LINE_PREFIX}${caption}`] : []));
  if (lines.length === 0) return body;
  return cutToLength([...(body ? [body] : []), ...lines].join('\n'), MAX_TEXT_LENGTH);
}

// The longest text one send carries (F012), in UTF-16 code units: the longest the bridge stores.
export const MAX_SEND_TEXT_LENGTH = MAX_TEXT_LENGTH;
/**
 * Where a send request is (D03 outbox): F012's statuses, F013's retry_wait (a failed attempt waits to retry), F016's
 * scheduled (waiting for its sendAt), F017's cancelled (by the owner or an agent, before the Mac sent it), and
 * unconfirmed: it may have been sent but no sent row confirms it (check Messages), so it is never sent again.
 */
export type OutboxStatus = 'scheduled' | 'queued' | 'claimed' | 'sending' | 'retry_wait' | 'sent' | 'delivered' | 'failed' | 'unconfirmed' | 'cancelled';
/** The statuses of a request still open: the Mac may yet send it. */
export const OPEN_STATUSES = ['scheduled', 'queued', 'claimed', 'sending', 'retry_wait'] as const satisfies readonly OutboxStatus[];
export type OpenStatus = (typeof OPEN_STATUSES)[number];
/** A tapback's types, in chat.db's associated_message_type order (2000 love … 2006 emoji). */
export const REACTION_TYPES = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji'] as const;
/**
 * How long a claimed or sending request is the Mac app's before it may be recovered (F015), in seconds from its claimedAt
 * or sendingAt, when system/settings sets none: past the Mac app's 60 s wait for a sent row, and some clock skew.
 */
export const DEFAULT_CLAIM_LEASE_SECONDS = 120;
/** The Messages account an attempt sends through (F013): iMessage, or SMS once a phone number's iMessage attempts failed. */
export type SendService = 'iMessage' | 'SMS';
/** Who a send goes to: an existing chat by its GUID, a phone number (E.164) or email handle, or no one valid. */
export type Recipient = { kind: 'chat'; chatGuid: string } | { kind: 'handle'; handle: string } | { kind: 'invalid' };

/**
 * The phone regions a number typed without its country code may be read in (F025, the owner's defaultPhoneRegion): each
 * region's ISO 3166 code, its calling code (digits), and the trunk prefix a national number starts with that E.164 drops
 * ('' where none is dropped, e.g. IT keeps its leading 0; '1' for the North American regions, read by their own rule).
 * The Mac app names each region itself (Intl.DisplayNames).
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
/** A supported phone region's ISO code. */
export type PhoneRegion = (typeof PHONE_REGIONS)[number]['code'];

/** Whether this is a supported phone region's code. */
export function isPhoneRegion(value: unknown): value is PhoneRegion {
  return PHONE_REGIONS.some(({ code }) => code === value);
}

const CHAT_GUID = /^(iMessage|SMS|RCS|any);[-+];.+/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const PHONE_PUNCTUATION = /[\s\-.()]/g;
const INTERNATIONAL_PHONE = /^\+\d{8,15}$/;
const US_PHONE = /^1?\d{10}$/;
// The North American regions' calling code, whose numbers keep F012's rule, and the international prefix "00" that
// stands for "+" in a number typed with it.
const NANP_CALLING_CODE = '1';
const INTERNATIONAL_PREFIX = '00';

/**
 * The recipient a send's `to` names (D03 rule 5): a chat GUID as it is (a document id); an email trimmed and lowercased
 * (one "@", a dot in the domain, no spaces, within MAX_HANDLE_LENGTH); a phone number without its spaces, dashes, dots
 * and parentheses, as E.164: "+" and 8-15 digits as is; in a North American region (US, the default, and CA), 10 digits
 * with "+1", or 11 digits starting with 1 with "+"; a leading "00" read as "+"; in any other region (F025), the national
 * number without its trunk prefix after "+" and the region's calling code. Anything else is invalid.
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

/**
 * The key a handle matches a trusted person's phone number or email by (F018, D03), the one home of that rule: an email
 * (it has an "@") trimmed and lowercased; otherwise the handle's digits, the last 10 (all of them when fewer), so
 * "+15551234567", "5551234567" and "(555) 123-4567" match. Undefined for a handle with no "@" and no digits. Two numbers
 * whose last 10 digits agree match, whatever their country codes.
 */
export function handleMatchKey(handle: string): string | undefined {
  const trimmed = handle.trim();
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  const digits = trimmed.replace(/\D/g, '');
  return digits === '' ? undefined : digits.slice(-10);
}

/** A send's text as both sides hash it (and the Mac app shows it in a new conversation): NFC, CRLF and CR as LF, trailing white space trimmed. */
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
