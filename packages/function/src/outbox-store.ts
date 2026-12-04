// The outbox (D03): send requests, each changed only in a transaction that reads its current state first, so a status
// moves only along a legal transition (F012: queued -> claimed -> sending -> sent or failed; sent -> delivered or failed
// is message-store.ts's, from the synced message; F013: sending -> retry_wait -> claimed once nextAttemptAt is due). A
// request is created once per requestId: a retry with the same creator, recipient and text answers the stored request,
// and anything else under that requestId conflicts. Its limits and backoff are copied from system/settings at creation,
// and the claim is the one place that decides the service an attempt sends through. A status read never carries the
// text. Nothing here logs.
import { FieldValue, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore';
import { normalizeRecipient, textHash, type OutboxStatus, type Recipient, type SendService } from './api-contract.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { sentOutcome, settingsDocument } from './message-store.js';
import type { CreateSendInput, RecordAttemptInput } from './router.js';

/** What outbox.create answers: the request and its status, and whether it was already stored (no second send). */
export type Created = { requestId: string; status: OutboxStatus; alreadyExisted?: true };
/** How an attempt was sent (D02): to a chat, to a handle as a participant, or in a new conversation (ui, F014). */
type SendMethod = RecordAttemptInput['attempt']['method'];
/**
 * What outbox.claim answers: the recipient, text and hash of a request this call claimed, with the attempt's number, the
 * service it sends through and the method of the request's previous (failed) attempt, null on the first; or that it
 * claimed none.
 */
export type Claimed = { claimed: true; to: string; text: string; textHash: string; attempt: number; service: SendService; lastMethod: SendMethod | null } | { claimed: false };
/** One attempt to send a request, as outbox.status gives it. */
export type Attempt = Omit<RecordAttemptInput['attempt'], 'at'> & { n: number; at: string | null };
/** What outbox.status answers: where a request is, never its text. Times are ISO; null until reached. */
export type SendStatus = {
  requestId: string;
  to: string;
  status: OutboxStatus;
  reason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  sentMessageGuid: string | null;
  /** When a request in retry_wait is due to be claimed again. */
  nextAttemptAt: string | null;
  attempts: Attempt[];
};
type StoredAttempt = Omit<Attempt, 'at'> & { at: Timestamp };

/** A request's limits and backoff (D03), copied from system/settings' data when it is created. */
type Limits = { maxAttempts: number; imessageAttemptsBeforeSms: number; backoffBaseSeconds: number; backoffMaxSeconds: number };
type Backoff = Pick<Limits, 'backoffBaseSeconds' | 'backoffMaxSeconds'>;

// A request's limits when system/settings' data has none (D01: 15 attempts, 5 as iMessage, 30 s doubling to 1 h).
const DEFAULT_LIMITS: Limits = { maxAttempts: 15, imessageAttemptsBeforeSms: 5, backoffBaseSeconds: 30, backoffMaxSeconds: 3_600 };
// Why a request whose last attempt failed ends failed.
const ATTEMPTS_EXHAUSTED = 'attempts_exhausted';

/**
 * Creates the request, unless its requestId is stored: then the stored request when it is this creator's, to the same
 * recipient with the same text, else undefined (a conflict). A recipient that is no handle or chat, or a chat that is
 * not stored, makes it failed at once; any other is queued. Its limits are system/settings' at creation.
 */
export async function createSend({ requestId, to, text }: CreateSendInput, createdBy: string): Promise<Created | undefined> {
  const recipient = normalizeRecipient(to);
  const fields = { to: storedRecipient(recipient, to), textHash: await textHash(text), createdBy };
  const ref = outboxDocument(requestId);
  return db.runTransaction(async (transaction) => {
    const chatRefs = recipient.kind === 'chat' ? [db.collection('chats').doc(recipient.chatGuid)] : [];
    const [stored, settings, chat] = await transaction.getAll(ref, settingsDocument(), ...chatRefs);
    if (stored?.exists) return sameRequest(stored, fields) ? { requestId, status: stored.get('status') as OutboxStatus, alreadyExisted: true } : undefined;
    const reason = failureOf(recipient, chat);
    const status: OutboxStatus = reason === null ? 'queued' : 'failed';
    transaction.create(ref, { ...fields, text, status, reason, ...limitsOf(settings, 'data.'), ...NEW_REQUEST, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { requestId, status };
  });
}

/** Where the request is, or undefined when no request has this requestId. */
export async function sendStatus(requestId: string): Promise<SendStatus | undefined> {
  const snapshot = await outboxDocument(requestId).get();
  if (!snapshot.exists) return undefined;
  const get = (field: string) => snapshot.get(field) ?? null;
  const time = (field: string) => isoOf(snapshot.get(field) as Timestamp | null | undefined);
  const attempts = storedAttempts(snapshot).map(({ at, ...attempt }) => ({ ...attempt, at: isoOf(at) }));
  return {
    requestId,
    to: snapshot.get('to') as string,
    status: snapshot.get('status') as OutboxStatus,
    reason: get('reason'),
    createdAt: time('createdAt'),
    updatedAt: time('updatedAt'),
    sentAt: time('sentAt'),
    deliveredAt: time('deliveredAt'),
    sentMessageGuid: get('sentMessageGuid'),
    nextAttemptAt: time('nextAttemptAt'),
    attempts,
  };
}

/**
 * Claims a queued request, or one in retry_wait whose nextAttemptAt has come, for the Mac app to send (-> claimed): its
 * recipient, text and hash, the attempt's number, its service (SMS for a phone number once its failed attempts reach
 * imessageAttemptsBeforeSms, else iMessage), and its previous attempt's method (F014). None otherwise.
 */
export function claimSend(requestId: string): Promise<Claimed> {
  return db.runTransaction(async (transaction) => {
    const stored = await transaction.get(outboxDocument(requestId));
    if (!isDue(stored)) return { claimed: false };
    transaction.update(stored.ref, { status: 'claimed', claimedAt: FieldValue.serverTimestamp(), nextAttemptAt: null, updatedAt: FieldValue.serverTimestamp() });
    const to = stored.get('to') as string;
    const attempts = storedAttempts(stored);
    const service = serviceOf(to, attempts.length, limitsOf(stored));
    const lastMethod = attempts.at(-1)?.method ?? null;
    return { claimed: true, to, text: stored.get('text') as string, textHash: stored.get('textHash') as string, attempt: attempts.length + 1, service, lastMethod };
  });
}

/** How long a request waits after its nth failed attempt: backoffBaseSeconds doubling per attempt, at most backoffMaxSeconds. */
export function retryDelayMs(failedAttempts: number, { backoffBaseSeconds, backoffMaxSeconds }: Backoff): number {
  return Math.min(backoffBaseSeconds * 2 ** (failedAttempts - 1), backoffMaxSeconds) * 1_000;
}

/** Marks a claimed request sending (claimed -> sending): its new status, or undefined when it is not claimed. */
export function markSending(requestId: string): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const stored = await transaction.get(outboxDocument(requestId));
    if (stored.get('status') !== 'claimed') return undefined;
    transaction.update(stored.ref, { status: 'sending', updatedAt: FieldValue.serverTimestamp() });
    return 'sending';
  });
}

/**
 * Records a sending request's attempt, numbered after the stored ones, and its outcome: sent as its message (delivered,
 * or failed on a send error, when the sync stored that message already), or failed for its reason: in retry_wait until
 * its backoff has passed while it has attempts left, else failed as attempts_exhausted. Its new status, or undefined when
 * it is not sending.
 */
export function recordAttempt({ requestId, attempt, outcome, sentMessageGuid, reason }: RecordAttemptInput): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const messageRefs = outcome === 'sent' && sentMessageGuid !== undefined ? [db.collection('messages').doc(sentMessageGuid)] : [];
    const [stored, message] = await transaction.getAll(outboxDocument(requestId), ...messageRefs);
    if (stored?.get('status') !== 'sending') return undefined;
    const attempts = storedAttempts(stored);
    const { at, ...recorded } = attempt;
    const n = attempts.length + 1;
    const fields = {
      attempts: [...attempts, { n, ...recorded, at: Timestamp.fromMillis(at) }],
      updatedAt: FieldValue.serverTimestamp(),
      ...(outcome === 'sent'
        ? { status: 'sent', reason: null, sentMessageGuid, sentAt: FieldValue.serverTimestamp(), ...sentOutcome(message?.data() ?? {}) }
        : afterFailure(n, reason, limitsOf(stored))),
    };
    transaction.update(stored.ref, fields);
    return fields.status as OutboxStatus;
  });
}

// outbox/<requestId>.
function outboxDocument(requestId: string) {
  return db.collection('outbox').doc(requestId);
}

// The fields a new request starts with, beyond its own (D03): not claimed, to send now, with no attempts yet.
const NEW_REQUEST = { claimedAt: null, sendAt: null, timezone: null, attempts: [], nextAttemptAt: null, sentMessageGuid: null };

// The recipient as stored: a chat's GUID, a normalized handle, or, for neither, what was asked for, trimmed.
function storedRecipient(recipient: Recipient, to: string): string {
  if (recipient.kind === 'chat') return recipient.chatGuid;
  return recipient.kind === 'handle' ? recipient.handle : to.trim();
}

// Whether the stored request is the one asked for again: the same creator, recipient and text.
function sameRequest(stored: DocumentSnapshot, fields: Record<string, string>): boolean {
  return Object.entries(fields).every(([field, value]) => stored.get(field) === value);
}

// Why a request to this recipient fails at once: no handle or chat, or a chat not stored; null when it can be sent.
function failureOf(recipient: Recipient, chat: DocumentSnapshot | undefined): string | null {
  if (recipient.kind === 'invalid') return 'invalid_recipient';
  return recipient.kind === 'chat' && !chat?.exists ? 'chat_not_found' : null;
}

// Limits stored under this prefix (system/settings' "data.", or a request's own, ""), each a positive integer, else the
// default.
function limitsOf(document: DocumentSnapshot | undefined, prefix = ''): Limits {
  const limit = (field: keyof Limits) => {
    const value: unknown = document?.get(`${prefix}${field}`);
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : DEFAULT_LIMITS[field];
  };
  return { maxAttempts: limit('maxAttempts'), imessageAttemptsBeforeSms: limit('imessageAttemptsBeforeSms'), backoffBaseSeconds: limit('backoffBaseSeconds'), backoffMaxSeconds: limit('backoffMaxSeconds') };
}

// The request's attempts, as stored.
function storedAttempts(stored: DocumentSnapshot): StoredAttempt[] {
  return (stored.get('attempts') as StoredAttempt[] | undefined) ?? [];
}

// Whether a claim may take the request now: queued, or in retry_wait with its nextAttemptAt come.
function isDue(stored: DocumentSnapshot): boolean {
  const status: unknown = stored.get('status');
  const nextAttemptAt = stored.get('nextAttemptAt') as Timestamp | null | undefined;
  return status === 'queued' || (status === 'retry_wait' && nextAttemptAt instanceof Timestamp && nextAttemptAt.toMillis() <= Date.now());
}

// The service an attempt to `to` sends through: SMS for a phone number (E.164) once imessageAttemptsBeforeSms attempts
// have failed; iMessage for any other, emails and chats included. Every stored attempt of a claimable request failed,
// and each one before the switch was sent as iMessage whatever service its matched row recorded (RCS, SMS), so the
// count is all of them, and the switch is one-way.
function serviceOf(to: string, failedAttempts: number, { imessageAttemptsBeforeSms }: Limits): SendService {
  const recipient = normalizeRecipient(to);
  const phone = recipient.kind === 'handle' && !recipient.handle.includes('@');
  return phone && failedAttempts >= imessageAttemptsBeforeSms ? 'SMS' : 'iMessage';
}

// What a failed nth attempt makes of the request: retry_wait for its reason until its backoff has passed, while it has
// attempts left; else failed, exhausted.
function afterFailure(n: number, reason: string | undefined, limits: Limits) {
  if (n >= limits.maxAttempts) return { status: 'failed', reason: ATTEMPTS_EXHAUSTED, nextAttemptAt: null };
  return { status: 'retry_wait', reason, nextAttemptAt: Timestamp.fromMillis(Date.now() + retryDelayMs(n, limits)) };
}
