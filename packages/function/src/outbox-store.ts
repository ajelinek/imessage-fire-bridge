// The outbox (D03): send requests, each changed only in a transaction that reads its current state first, so a status
// moves only along a legal transition (F012: queued -> claimed -> sending -> sent or failed; sent -> delivered or failed
// is message-store.ts's, from the synced message). A request is created once per requestId: a retry with the same
// creator, recipient and text answers the stored request, and anything else under that requestId conflicts. A status
// read never carries the text. Nothing here logs.
import { FieldValue, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore';
import { normalizeRecipient, textHash, type OutboxStatus, type Recipient } from './api-contract.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { sentOutcome, settingsDocument } from './message-store.js';
import type { CreateSendInput, RecordAttemptInput } from './router.js';

/** What outbox.create answers: the request and its status, and whether it was already stored (no second send). */
export type Created = { requestId: string; status: OutboxStatus; alreadyExisted?: true };
/** What outbox.claim answers: the recipient, text and hash of a request this call claimed, or that it claimed none. */
export type Claimed = { claimed: true; to: string; text: string; textHash: string } | { claimed: false };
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
  attempts: Attempt[];
};
type StoredAttempt = Omit<Attempt, 'at'> & { at: Timestamp };

// A request's limits when system/settings' data has none (D03).
const DEFAULT_MAX_ATTEMPTS = 15;
const DEFAULT_IMESSAGE_ATTEMPTS_BEFORE_SMS = 5;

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
    transaction.create(ref, { ...fields, text, status, reason, ...limitsOf(settings), ...NEW_REQUEST, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { requestId, status };
  });
}

/** Where the request is, or undefined when no request has this requestId. */
export async function sendStatus(requestId: string): Promise<SendStatus | undefined> {
  const snapshot = await outboxDocument(requestId).get();
  if (!snapshot.exists) return undefined;
  const get = (field: string) => snapshot.get(field) ?? null;
  const time = (field: string) => isoOf(snapshot.get(field) as Timestamp | null | undefined);
  const attempts = ((snapshot.get('attempts') as StoredAttempt[] | undefined) ?? []).map(({ at, ...attempt }) => ({ ...attempt, at: isoOf(at) }));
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
    attempts,
  };
}

/** Claims a queued request for the Mac app to send (queued -> claimed): its recipient, text and hash; none otherwise. */
export function claimSend(requestId: string): Promise<Claimed> {
  return db.runTransaction(async (transaction) => {
    const stored = await transaction.get(outboxDocument(requestId));
    if (stored.get('status') !== 'queued') return { claimed: false };
    transaction.update(stored.ref, { status: 'claimed', claimedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { claimed: true, to: stored.get('to') as string, text: stored.get('text') as string, textHash: stored.get('textHash') as string };
  });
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
 * or failed on a send error, when the sync stored that message already), or failed for its reason. Its new status, or
 * undefined when it is not sending.
 */
export function recordAttempt({ requestId, attempt, outcome, sentMessageGuid, reason }: RecordAttemptInput): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const messageRefs = outcome === 'sent' && sentMessageGuid !== undefined ? [db.collection('messages').doc(sentMessageGuid)] : [];
    const [stored, message] = await transaction.getAll(outboxDocument(requestId), ...messageRefs);
    if (stored?.get('status') !== 'sending') return undefined;
    const attempts = (stored.get('attempts') as StoredAttempt[] | undefined) ?? [];
    const { at, ...recorded } = attempt;
    const fields = {
      attempts: [...attempts, { n: attempts.length + 1, ...recorded, at: Timestamp.fromMillis(at) }],
      updatedAt: FieldValue.serverTimestamp(),
      ...(outcome === 'sent'
        ? { status: 'sent', sentMessageGuid, sentAt: FieldValue.serverTimestamp(), ...sentOutcome(message?.data() ?? {}) }
        : { status: 'failed', reason }),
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

// A request's limits, from system/settings' data, else the defaults.
function limitsOf(settings: DocumentSnapshot | undefined): { maxAttempts: number; imessageAttemptsBeforeSms: number } {
  const limit = (field: string, fallback: number) => {
    const value: unknown = settings?.get(`data.${field}`);
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
  };
  return { maxAttempts: limit('maxAttempts', DEFAULT_MAX_ATTEMPTS), imessageAttemptsBeforeSms: limit('imessageAttemptsBeforeSms', DEFAULT_IMESSAGE_ATTEMPTS_BEFORE_SMS) };
}
