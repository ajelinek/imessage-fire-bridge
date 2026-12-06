// The outbox (D03): send requests, each changed only in a transaction that reads its current state first, so a status
// moves only along a legal transition (F012: queued -> claimed -> sending -> sent or failed; sent -> delivered or failed
// is message-store.ts's, from the synced message; F013: sending -> retry_wait -> claimed once nextAttemptAt is due). A
// request is created once per requestId: a retry with the same creator, recipient and text answers the stored request,
// and anything else under that requestId conflicts. Its limits (retry limit, SMS switch, claim lease) are copied from
// system/settings at creation, and its recipient read in the owner's default phone region then (F025); the backoff is
// read from system/settings at each failure (F025: a change applies from every open request's next failed attempt). The
// claim is the one place that decides the service an attempt sends through. A status read never carries the
// text. F015: a claimed or sending request is the Mac app's for its lease (claimLeaseSeconds from claimedAt, or from
// sendingAt, which markSending stores with the attempt's method and the Mac app's own start time); once that has ended
// the Mac app recovers it. A claimed one goes back in the queue (claimed -> queued, no attempt counted): it was never
// sent, since sending is marked before Messages is asked. A sending one is recovered by what the Mac app found in chat.db:
// a clean row records it sent (unless another request was sent as that row: then it counts as none), an errored row a
// send_error attempt, and no row a no_match one that ends it unconfirmed (it may have gone out; never retried). F016: a
// request created with a sendAt (a local date-time, read in the caller's zone or else the owner's, system/settings'
// data.ownerTimezone) still ahead is scheduled, and a claim takes it once its sendAt has come by server time (scheduled
// -> claimed); one now or past is queued. Either way its sendAt and zone are stored, and a replay matches only the same
// sendAt. F017: the owner's and agents' side of an open request (listing it, editing it while scheduled or queued,
// cancelling it while scheduled, queued or in retry_wait) is pending-sends.ts's, built on the helpers this module
// exports; every other transition is this module's (or message-store.ts's), and a claim never takes a cancelled
// request. F019: while system/settings pauses every send (send-pause.ts), a claim of a request that is due takes
// nothing and answers paused, so the first attempt, a retry and a scheduled send come due all wait; an attempt claimed
// before the pause goes ahead. Everything else is unchanged by a pause. Nothing here logs.
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { DEFAULT_CLAIM_LEASE_SECONDS, normalizeRecipient, textHash, type OutboxStatus, type Recipient, type SendService } from './api-contract.js';
import { db } from './firebase.js';
import { canonicalTimeZone, instantOfLocal, localOfInstant } from './local-time.js';
import { isoOf } from './message-reads.js';
import { sentOutcome, settingsDocument } from './message-store.js';
import type { CreateSendInput, MarkSendingInput, RecordAttemptInput, RecoverInput } from './router.js';
import { sendsPausedIn } from './send-pause.js';
import { DEFAULT_OWNER_SETTINGS, ownerSettingsOf, type OwnerSettings } from './settings.js';

/**
 * A request's schedule as an answer shows it (F016): its sendAt (ISO, UTC), the local time that is in its zone (a time a
 * DST gap skipped shows the time it moved to), and the zone.
 */
export type ScheduleView = { sendAt: string; localSendAt: string; timezone: string };
/**
 * What outbox.create answers: the request and its status, whether it was already stored (no second send), and (F016) its
 * schedule, only for a request created with a sendAt.
 */
export type Created = { requestId: string; status: OutboxStatus; alreadyExisted?: true } & Partial<ScheduleView>;
/**
 * Who asked for a request, as stored and answered: the owner, or a trusted person's stored message (router.ts checks it
 * before creating), with that person's name at send time.
 */
export type AskedBy = { kind: 'owner' } | { kind: 'trusted_message'; messageGuid: string; fullName: string };
/** What outbox.create answers when a sendAt names no zone and the owner's is not known (F016): nothing is stored. */
export const NO_TIMEZONE = 'no_timezone';
/** Why a request to a recipient fails at once: no handle or chat, or a chat that is not stored. */
export type RecipientFailure = 'invalid_recipient' | 'chat_not_found';
/** How an attempt was sent (D02): to a chat, to a handle as a participant, or in a new conversation (ui, F014). */
type SendMethod = RecordAttemptInput['attempt']['method'];
/**
 * What outbox.claim answers: the recipient, text and hash of a request this call claimed, with the attempt's number, the
 * service it sends through and the method of the request's previous (failed) attempt, null on the first; or that it
 * claimed none, and (F019) paused when it was due but every send is paused.
 */
export type Claimed = { claimed: true; to: string; text: string; textHash: string; attempt: number; service: SendService; lastMethod: SendMethod | null } | { claimed: false; paused?: true };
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
  /** Who asked for it; null for a request stored before askedBy existed. */
  askedBy: AskedBy | null;
} & { [Field in keyof ScheduleView]: ScheduleView[Field] | null };
/**
 * What outbox.recover answers (F015): the request's new status, or why it was left as it is: its lease has not ended, it
 * is not claimed or sending, or its status is not the one the Mac app's finding was made for.
 */
export type Recovered = { recovered: true; status: OutboxStatus } | { recovered: false; reason: 'not_expired' | 'not_recoverable' | 'status_changed' };
type StoredAttempt = Omit<Attempt, 'at'> & { at: Timestamp };
/** An attempt and its outcome, as recordAttempt records it. */
type AttemptRecord = Omit<RecordAttemptInput, 'requestId'>;

/** A request's limits and (F015) claim lease (D03), copied from system/settings' data when it is created. */
type Limits = Pick<OwnerSettings, 'maxAttempts' | 'imessageAttemptsBeforeSms'> & { claimLeaseSeconds: number };
/** How long a failed attempt waits (F025: the owner's current settings). */
type Backoff = Pick<OwnerSettings, 'backoffBaseSeconds' | 'backoffMaxSeconds'>;
/** When a request is to be sent (F016), epoch ms, and the zone its sendAt was read in; both null to send now. */
export type Schedule = { sendAtMs: number; timezone: string } | { sendAtMs: null; timezone: null };

// A request's limits when it holds none: the owner's default settings (settings.ts), and F015's 120 s lease.
const DEFAULT_LIMITS: Limits = {
  maxAttempts: DEFAULT_OWNER_SETTINGS.maxAttempts,
  imessageAttemptsBeforeSms: DEFAULT_OWNER_SETTINGS.imessageAttemptsBeforeSms,
  claimLeaseSeconds: DEFAULT_CLAIM_LEASE_SECONDS,
};
// Why a request whose last attempt failed ends failed.
const ATTEMPTS_EXHAUSTED = 'attempts_exhausted';

/**
 * Creates the request, unless its requestId is stored: then the stored request when it is this creator's, to the same
 * recipient with the same text and sendAt, else undefined (a conflict). A recipient that is no handle or chat, or a chat
 * that is not stored, makes it failed at once; any other is scheduled while its sendAt is ahead (F016), else queued. Its
 * limits, and (F025) the region its recipient is read in, are system/settings' at creation. NO_TIMEZONE when its sendAt
 * names no zone and the owner's is not known. Who asked is resolved (askedBy, which checks it and may throw) only when no
 * request is stored, so a replay answers the stored request whatever its citation now checks out as.
 */
export async function createSend({ requestId, to, text, sendAt, timezone }: CreateSendInput, createdBy: string, askedBy: () => Promise<AskedBy>): Promise<Created | typeof NO_TIMEZONE | undefined> {
  const hash = await textHash(text);
  const ref = outboxDocument(requestId);
  return db.runTransaction(async (transaction) => {
    // A chat's GUID reads the same in every region, so its chat is read with the settings.
    const [stored, settings, chat] = await transaction.getAll(ref, settingsDocument(), ...chatRefs(normalizeRecipient(to)));
    const recipient = normalizeRecipient(to, ownerSettingsOf(settings).defaultPhoneRegion);
    const fields = { to: storedRecipient(recipient, to), textHash: hash, createdBy };
    const schedule = scheduleOf(sendAt, timezone, settings);
    if (schedule === undefined) return NO_TIMEZONE;
    if (stored?.exists && !sameRequest(stored, fields, schedule)) return undefined;
    if (stored?.exists) return { requestId, status: stored.get('status') as OutboxStatus, ...scheduleView(storedSchedule(stored)), alreadyExisted: true };
    const reason = failureOf(recipient, chat);
    const status = newStatus(reason, schedule);
    const when = schedule.sendAtMs === null ? {} : { sendAt: Timestamp.fromMillis(schedule.sendAtMs), timezone: schedule.timezone };
    transaction.create(ref, { ...fields, text, askedBy: await askedBy(), status, reason, ...newLimits(settings), ...NEW_REQUEST, ...when, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() });
    return { requestId, status, ...scheduleView(schedule) };
  });
}

/** Makes the owner's time zone (F016) this one, by its canonical name, in system/settings' data, its other fields kept. */
export async function setOwnerTimezone(timezone: string): Promise<string> {
  const canonical = canonicalTimeZone(timezone) ?? timezone;
  await settingsDocument().set({ data: { ownerTimezone: canonical }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return canonical;
}

/** Where the request is, or undefined when no request has this requestId. */
export async function sendStatus(requestId: string): Promise<SendStatus | undefined> {
  const snapshot = await outboxDocument(requestId).get();
  return snapshot.exists ? sendStatusOf(snapshot) : undefined;
}

/** A stored request as outbox.status (and, F021, the send history) shows it: never its text. */
export function sendStatusOf(snapshot: DocumentSnapshot): SendStatus {
  const get = (field: string) => snapshot.get(field) ?? null;
  const time = (field: string) => isoOf(snapshot.get(field) as Timestamp | null | undefined);
  const attempts = storedAttempts(snapshot).map(({ at, ...attempt }) => ({ ...attempt, at: isoOf(at) }));
  return {
    requestId: snapshot.id,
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
    askedBy: get('askedBy'),
    ...scheduleShown(snapshot),
  };
}

/**
 * Claims a queued request, one in retry_wait whose nextAttemptAt has come, or (F016) a scheduled one whose sendAt has
 * come, for the Mac app to send (-> claimed): its recipient, text and hash, the attempt's number, its service (SMS for
 * a phone number once its failed attempts reach imessageAttemptsBeforeSms, else iMessage), and its previous attempt's
 * method (F014). None otherwise; none, paused, while system/settings pauses every send (F019).
 */
export function claimSend(requestId: string): Promise<Claimed> {
  return db.runTransaction(async (transaction) => {
    const [stored, settings] = await transaction.getAll(outboxDocument(requestId), settingsDocument());
    if (stored === undefined || !isDue(stored)) return { claimed: false };
    if (sendsPausedIn(settings)) return { claimed: false, paused: true };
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

/**
 * Marks a claimed request sending (claimed -> sending), when (sendingAt, server time: its lease starts again;
 * sendingStartedAt, the Mac app's own time, which its chat.db dates share) and by what method (F015): its new status, or
 * undefined when it is not claimed.
 */
export function markSending({ requestId, method, startedAt }: MarkSendingInput): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const stored = await transaction.get(outboxDocument(requestId));
    if (stored.get('status') !== 'claimed') return undefined;
    const inFlight = { sendingAt: FieldValue.serverTimestamp(), sendingMethod: method ?? null, sendingStartedAt: startedAt === undefined ? null : Timestamp.fromMillis(startedAt) };
    transaction.update(stored.ref, { status: 'sending', ...inFlight, updatedAt: FieldValue.serverTimestamp() });
    return 'sending';
  });
}

/**
 * Records a sending request's attempt, numbered after the stored ones, and its outcome: sent as its message (delivered,
 * or failed on a send error, when the sync stored that message already), unconfirmed for its reason (never retried), or
 * failed for its reason: in retry_wait until its backoff has passed while it has attempts left, else failed as
 * attempts_exhausted. Its new status, or undefined when it is not sending.
 */
export function recordAttempt({ requestId, ...record }: RecordAttemptInput): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const [stored, settings, message] = await readRequest(transaction, requestId, record.outcome === 'sent' ? record.sentMessageGuid : undefined);
    if (stored?.get('status') !== 'sending') return undefined;
    return applyAttempt(transaction, { stored, settings, message }, record);
  });
}

/**
 * Recovers a claimed or sending request whose lease has ended by server time (F015). A claimed one goes back in the
 * queue, unclaimed, with no attempt counted, whatever the Mac app found: it was never sent, so any row is another send's.
 * A sending one is recovered by what the Mac app found in chat.db: a clean row records it sent as that row (as
 * recordAttempt does), unless another request was sent as that row, when it counts as none; an errored row records a
 * send_error attempt, failing as recordAttempt's do, and no row a no_match one, unconfirmed. Any other request, one
 * whose lease has not ended, or one whose status is not the one the finding was made for (the Mac app's view of it out of date: a
 * sending request is never failed by a finding made without looking in chat.db), is left as it is.
 */
export async function recoverSend({ requestId, status: madeFor, found }: RecoverInput): Promise<Recovered> {
  const cleanGuid = found?.error === false ? found.sentMessageGuid : undefined;
  const others = cleanGuid === undefined ? [] : await othersSentAs(cleanGuid, requestId);
  return db.runTransaction(async (transaction) => {
    const [stored, settings, message] = await readRequest(transaction, requestId, cleanGuid);
    if (stored === undefined) return { recovered: false, reason: 'not_recoverable' };
    const declined = recoveryDeclined(stored, madeFor);
    if (declined !== undefined) return { recovered: false, reason: declined };
    if (madeFor === 'claimed') {
      transaction.update(stored.ref, { status: 'queued', claimedAt: null, updatedAt: FieldValue.serverTimestamp() });
      return { recovered: true, status: 'queued' };
    }
    const row = cleanGuid !== undefined && (await stillSentAs(transaction, others, cleanGuid)) ? null : found;
    return { recovered: true, status: applyAttempt(transaction, { stored, settings, message }, recoveredAttempt(stored, row)) };
  });
}

// Why a recovery of the stored request, by a finding made for this status, is declined (F015): it is not claimed or
// sending, its status is not that one, or its lease has not ended by server time; undefined when it is not.
function recoveryDeclined(stored: DocumentSnapshot, madeFor: RecoverInput['status']): Extract<Recovered, { recovered: false }>['reason'] | undefined {
  const status: unknown = stored.get('status');
  if (status !== 'claimed' && status !== 'sending') return 'not_recoverable';
  if (status !== madeFor) return 'status_changed';
  const leaseStart = leaseStartMs(stored);
  if (leaseStart === undefined || leaseStart + limitsOf(stored).claimLeaseSeconds * 1_000 > Date.now()) return 'not_expired';
  return undefined;
}

/** outbox/<requestId>. */
export function outboxDocument(requestId: string) {
  return db.collection('outbox').doc(requestId);
}

// The request, system/settings (F025: the backoff a failure waits) and the message it was sent as, when there is one.
function readRequest(transaction: Transaction, requestId: string, sentMessageGuid: string | undefined) {
  const messageRefs = sentMessageGuid === undefined ? [] : [db.collection('messages').doc(sentMessageGuid)];
  return transaction.getAll(outboxDocument(requestId), settingsDocument(), ...messageRefs);
}

// What an attempt is recorded against: the request, system/settings (F025), and the message it was sent as, if any.
type AttemptContext = { stored: DocumentSnapshot; settings: DocumentSnapshot | undefined; message: DocumentSnapshot | undefined };

// Records the attempt on the sending (or recovered) request, numbered after its stored ones, with its outcome, clearing
// its in-flight fields: its new status.
function applyAttempt(transaction: Transaction, context: AttemptContext, { attempt, ...outcome }: AttemptRecord): OutboxStatus {
  const attempts = storedAttempts(context.stored);
  const { at, ...recorded } = attempt;
  const n = attempts.length + 1;
  const fields = {
    attempts: [...attempts, { n, ...recorded, at: Timestamp.fromMillis(at) }],
    ...NOT_IN_FLIGHT,
    updatedAt: FieldValue.serverTimestamp(),
    ...afterOutcome(n, outcome, context),
  };
  transaction.update(context.stored.ref, fields);
  return fields.status as OutboxStatus;
}

// What the nth attempt's outcome makes of the request: sent as its message; unconfirmed for its reason (it may have gone
// out, so it is never retried); or a failure, waiting the owner's current backoff (F025) while it has attempts left.
function afterOutcome(n: number, { outcome, sentMessageGuid, reason }: Omit<AttemptRecord, 'attempt'>, { stored, settings, message }: AttemptContext) {
  if (outcome === 'sent') return { status: 'sent', reason: null, sentMessageGuid, sentAt: FieldValue.serverTimestamp(), ...sentOutcome(message?.data() ?? {}) };
  if (outcome === 'unconfirmed') return { status: 'unconfirmed', reason, nextAttemptAt: null };
  return afterFailure(n, reason, limitsOf(stored), ownerSettingsOf(settings));
}

// A sending request's in-flight fields once it is no longer sending (F015).
const NOT_IN_FLIGHT = { sendingAt: null, sendingMethod: null, sendingStartedAt: null };

// The requests other than this one sent as the message with this Messages ID (F015), read before the recovery's
// transaction: the Firestore emulator never answers a query inside one, so stillSentAs reads each again within it. A
// request sent as that ID between this query and the commit is not seen; that needs a second writer of sentMessageGuid
// at once, and only the one Mac app writes it, running each recover and recordAttempt one after another.
async function othersSentAs(sentMessageGuid: string, requestId: string): Promise<DocumentReference[]> {
  const sent = await db.collection('outbox').where('sentMessageGuid', '==', sentMessageGuid).limit(2).get();
  return sent.docs.filter(({ id }) => id !== requestId).map(({ ref }) => ref);
}

// Whether any of these requests is, within the transaction, still sent as that message: then its row is not this one's.
async function stillSentAs(transaction: Transaction, others: DocumentReference[], sentMessageGuid: string): Promise<boolean> {
  if (others.length === 0) return false;
  return (await transaction.getAll(...others)).some((other) => other.get('sentMessageGuid') === sentMessageGuid);
}

// When the request's lease started, epoch ms: a sending one's sendingAt (its claimedAt when marked before F015), a
// claimed one's claimedAt; undefined with neither, so its lease never ends.
function leaseStartMs(stored: DocumentSnapshot): number | undefined {
  const start: unknown = (stored.get('status') === 'sending' ? stored.get('sendingAt') : undefined) ?? stored.get('claimedAt');
  return start instanceof Timestamp ? start.toMillis() : undefined;
}

// The attempt a recovered sending request is recorded with (F015), by the method it was sending by (else, marked before
// F015, its recipient's usual one): sent as the clean row found, on the row's service; failed as send_error for an
// errored row; for no row, a no_match attempt on the service its claim named, begun when the Mac app began sending,
// unconfirmed as no_match, since it may have gone out.
function recoveredAttempt(stored: DocumentSnapshot, found: RecoverInput['found']): AttemptRecord {
  const to = stored.get('to') as string;
  const method = (stored.get('sendingMethod') as SendMethod | null | undefined) ?? (normalizeRecipient(to).kind === 'chat' ? 'chat' : 'participant');
  if (found === null) {
    const service = serviceOf(to, storedAttempts(stored).length, limitsOf(stored));
    const startedAt: unknown = stored.get('sendingStartedAt');
    const at = startedAt instanceof Timestamp ? startedAt.toMillis() : (leaseStartMs(stored) ?? Date.now());
    return { attempt: { service, method, at, result: 'no_match' }, outcome: 'unconfirmed', reason: 'no_match' };
  }
  const attempt = { service: found.service, method, at: found.at };
  if (found.error) return { attempt: { ...attempt, result: 'error' }, outcome: 'failed', reason: 'send_error' };
  return { attempt: { ...attempt, result: 'sent' }, outcome: 'sent', sentMessageGuid: found.sentMessageGuid };
}

// A send-now request's schedule, as outbox.status shows it (F016).
const NO_SCHEDULE = { sendAt: null, localSendAt: null, timezone: null };

/** The stored request's schedule as an answer shows it (F016): all null for a send-now request. */
export function scheduleShown(stored: DocumentSnapshot): { [Field in keyof ScheduleView]: ScheduleView[Field] | null } {
  return { ...NO_SCHEDULE, ...scheduleView(storedSchedule(stored)) };
}
// The fields a new request starts with, beyond its own (D03): not claimed, to send now, with no attempts yet.
const NEW_REQUEST = { claimedAt: null, sendAt: null, timezone: null, attempts: [], nextAttemptAt: null, sentMessageGuid: null, ...NOT_IN_FLIGHT };

/** The recipient as stored: a chat's GUID, a normalized handle, or, for neither, what was asked for, trimmed. */
export function storedRecipient(recipient: Recipient, to: string): string {
  if (recipient.kind === 'chat') return recipient.chatGuid;
  return recipient.kind === 'handle' ? recipient.handle : to.trim();
}

// Whether the stored request is the one asked for again: the same creator, recipient and text, and (F016) the same sendAt
// instant (none for both, to send now).
function sameRequest(stored: DocumentSnapshot, fields: Record<string, string>, { sendAtMs }: Schedule): boolean {
  return Object.entries(fields).every(([field, value]) => stored.get(field) === value) && storedSchedule(stored).sendAtMs === sendAtMs;
}

/** A new (or, F017, re-timed) request's status: failed for a reason, scheduled while its sendAt is ahead, else queued. */
export function newStatus(reason: string | null, { sendAtMs }: Schedule): OutboxStatus {
  if (reason !== null) return 'failed';
  return sendAtMs !== null && sendAtMs > Date.now() ? 'scheduled' : 'queued';
}

/**
 * The schedule a create (or, F017, an edit) asks for (F016): its sendAt read in its timezone, else the owner's
 * (system/settings' data); none without a sendAt; undefined when it names no zone and the owner's is not known.
 */
export function scheduleOf(sendAt: string | undefined, timezone: string | undefined, settings: DocumentSnapshot | undefined): Schedule | undefined {
  if (sendAt === undefined) return { sendAtMs: null, timezone: null };
  const owner: unknown = settings?.get('data.ownerTimezone');
  const zone = canonicalTimeZone(timezone ?? (typeof owner === 'string' ? owner : ''));
  return zone === undefined ? undefined : { sendAtMs: instantOfLocal(sendAt, zone), timezone: zone };
}

/** The stored request's schedule (F016); none for a send-now request. */
export function storedSchedule(stored: DocumentSnapshot): Schedule {
  const sendAt: unknown = stored.get('sendAt');
  const timezone: unknown = stored.get('timezone');
  return sendAt instanceof Timestamp && typeof timezone === 'string' ? { sendAtMs: sendAt.toMillis(), timezone } : { sendAtMs: null, timezone: null };
}

// A schedule as an answer shows it; nothing for none.
function scheduleView({ sendAtMs, timezone }: Schedule): ScheduleView | Record<string, never> {
  if (sendAtMs === null) return {};
  return { sendAt: new Date(sendAtMs).toISOString(), localSendAt: localOfInstant(sendAtMs, timezone), timezone };
}

/** The stored chat a request to this recipient goes to, to read with the request: none unless it is a chat's GUID. */
export function chatRefs(recipient: Recipient | undefined): DocumentReference[] {
  return recipient?.kind === 'chat' ? [db.collection('chats').doc(recipient.chatGuid)] : [];
}

/** Why a request to this recipient fails at once: no handle or chat, or a chat not stored; null when it can be sent. */
export function failureOf(recipient: Recipient, chat: DocumentSnapshot | undefined): RecipientFailure | null {
  if (recipient.kind === 'invalid') return 'invalid_recipient';
  return recipient.kind === 'chat' && !chat?.exists ? 'chat_not_found' : null;
}

// The limits a new request copies: the owner's retry limit and SMS switch (settings.ts), and system/settings' claim lease.
function newLimits(settings: DocumentSnapshot | undefined): Limits {
  const { maxAttempts, imessageAttemptsBeforeSms } = ownerSettingsOf(settings);
  return { maxAttempts, imessageAttemptsBeforeSms, claimLeaseSeconds: limitsOf(settings, 'data.').claimLeaseSeconds };
}

// Limits stored under this prefix (system/settings' "data.", or a request's own, ""), each a positive integer, else the
// default.
function limitsOf(document: DocumentSnapshot | undefined, prefix = ''): Limits {
  const limit = (field: keyof Limits): [keyof Limits, number] => {
    const value: unknown = document?.get(`${prefix}${field}`);
    return [field, typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : DEFAULT_LIMITS[field]];
  };
  return Object.fromEntries((Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]).map(limit)) as Limits;
}

/** The request's attempts, as stored. */
export function storedAttempts(stored: DocumentSnapshot): StoredAttempt[] {
  return (stored.get('attempts') as StoredAttempt[] | undefined) ?? [];
}

// Whether a claim may take the request now: queued, in retry_wait with its nextAttemptAt come, or (F016) scheduled with
// its sendAt come, by server time.
function isDue(stored: DocumentSnapshot): boolean {
  const status: unknown = stored.get('status');
  if (status === 'queued') return true;
  const field = typeof status === 'string' ? DUE_AT[status] : undefined;
  const dueAt: unknown = field === undefined ? undefined : stored.get(field);
  return dueAt instanceof Timestamp && dueAt.toMillis() <= Date.now();
}

// The field that says when a request waiting in this status may be claimed.
const DUE_AT: Partial<Record<string, string>> = { retry_wait: 'nextAttemptAt', scheduled: 'sendAt' };

// The service an attempt to `to` sends through: SMS for a phone number (E.164) once imessageAttemptsBeforeSms attempts
// have failed; iMessage for any other, emails and chats included. Every stored attempt of a claimable request failed,
// and each one before the switch was sent as iMessage whatever service its matched row recorded (RCS, SMS), so the
// count is all of them, and the switch is one-way.
function serviceOf(to: string, failedAttempts: number, { imessageAttemptsBeforeSms }: Limits): SendService {
  const recipient = normalizeRecipient(to);
  const phone = recipient.kind === 'handle' && !recipient.handle.includes('@');
  return phone && failedAttempts >= imessageAttemptsBeforeSms ? 'SMS' : 'iMessage';
}

// What a failed nth attempt makes of the request: retry_wait for its reason until the backoff has passed, while it has
// attempts left by its own limits; else failed, exhausted.
function afterFailure(n: number, reason: string | undefined, { maxAttempts }: Limits, backoff: Backoff) {
  if (n >= maxAttempts) return { status: 'failed', reason: ATTEMPTS_EXHAUSTED, nextAttemptAt: null };
  return { status: 'retry_wait', reason, nextAttemptAt: Timestamp.fromMillis(Date.now() + retryDelayMs(n, backoff)) };
}
