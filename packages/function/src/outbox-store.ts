// The outbox: send requests and their status transitions. Every change runs in a transaction that reads the current
// state first, so a status only moves along a legal transition. A status read never carries the text, and nothing here logs.
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { DEFAULT_CLAIM_LEASE_SECONDS, normalizeRecipient, textHash, type OutboxStatus, type Recipient, type SendService } from './api-contract.js';
import { requestingApps, type RequestingApp } from './connected-apps.js';
import { db } from './firebase.js';
import { canonicalTimeZone, instantOfLocal, localOfInstant } from './local-time.js';
import { isoOf } from './message-reads.js';
import { sentOutcome, settingsDocument } from './message-store.js';
import type { CreateSendInput, MarkSendingInput, RecordAttemptInput, RecoverInput } from './router.js';
import { sendsPausedIn } from './send-pause.js';
import { DEFAULT_OWNER_SETTINGS, ownerSettingsOf, type OwnerSettings } from './settings.js';

/** A request's schedule: sendAt (ISO, UTC), its local time in the zone (a DST-skipped time shows where it moved), and the zone. */
export type ScheduleView = { sendAt: string; localSendAt: string; timezone: string };
/** What outbox.create answers. alreadyExisted means a replay: nothing is sent twice. */
export type Created = { requestId: string; status: OutboxStatus; alreadyExisted?: true } & Partial<ScheduleView>;
/** Who asked for a request: the owner, or a trusted person's stored message (checked by router.ts before creating). */
export type AskedBy = { kind: 'owner' } | { kind: 'trusted_message'; messageGuid: string; fullName: string };
/** Answered when a sendAt names no zone and the owner's zone is unknown. Nothing is stored. */
export const NO_TIMEZONE = 'no_timezone';
export type RecipientFailure = 'invalid_recipient' | 'chat_not_found';
type SendMethod = RecordAttemptInput['attempt']['method'];
/**
 * What outbox.claim answers. lastMethod is the previous attempt's method when it was claimed on the same service, else
 * null (the first attempt, and the first after the switch to SMS); paused means it was due but sends are paused.
 */
export type Claimed = { claimed: true; to: string; text: string; textHash: string; attempt: number; service: SendService; lastMethod: SendMethod | null } | { claimed: false; paused?: true };
export type Attempt = Omit<RecordAttemptInput['attempt'], 'at'> & { n: number; at: string | null };
/** What outbox.status answers. Never carries the text. Times are ISO, null until reached. */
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
  nextAttemptAt: string | null;
  attempts: Attempt[];
  /** Who asked for it (or for its edited recipient or text); null for a request stored before askedBy existed. */
  askedBy: AskedBy | null;
  /** The app that last edited it, as requestedBy names an app, and when; both left out until it is edited. */
  editedBy?: RequestingApp;
  editedAt?: string | null;
} & { [Field in keyof ScheduleView]: ScheduleView[Field] | null };
export type Recovered = { recovered: true; status: OutboxStatus } | { recovered: false; reason: 'not_expired' | 'not_recoverable' | 'status_changed' };
type StoredAttempt = Omit<Attempt, 'at'> & { at: Timestamp };
type AttemptRecord = Omit<RecordAttemptInput, 'requestId'>;

/** Copied from system/settings when a request is created, so later settings changes don't affect it. */
type Limits = Pick<OwnerSettings, 'maxAttempts' | 'imessageAttemptsBeforeSms'> & { claimLeaseSeconds: number };
/** Read from the owner's current settings at each failure. */
type Backoff = Pick<OwnerSettings, 'backoffBaseSeconds' | 'backoffMaxSeconds'>;
/** sendAtMs is epoch ms; both null means send now. */
export type Schedule = { sendAtMs: number; timezone: string } | { sendAtMs: null; timezone: null };

const DEFAULT_LIMITS: Limits = {
  maxAttempts: DEFAULT_OWNER_SETTINGS.maxAttempts,
  imessageAttemptsBeforeSms: DEFAULT_OWNER_SETTINGS.imessageAttemptsBeforeSms,
  claimLeaseSeconds: DEFAULT_CLAIM_LEASE_SECONDS,
};
const ATTEMPTS_EXHAUSTED = 'attempts_exhausted';

/**
 * Creates the request once per requestId. A replay with the same creator, recipient, text and sendAt answers the stored
 * request; anything else under that id is a conflict (undefined). askedBy runs only when nothing is stored, so a replay
 * answers the stored request even if its citation no longer checks out.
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

export async function setOwnerTimezone(timezone: string): Promise<string> {
  const canonical = canonicalTimeZone(timezone) ?? timezone;
  await settingsDocument().set({ data: { ownerTimezone: canonical }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  return canonical;
}

export async function sendStatus(requestId: string): Promise<SendStatus | undefined> {
  const snapshot = await outboxDocument(requestId).get();
  return snapshot.exists ? sendStatusOf(snapshot, await requestingApps(db, editorsOf([snapshot]))) : undefined;
}

/** The client_ids that last edited these requests, for requestingApps; none for a request never edited. */
export function editorsOf(page: readonly DocumentSnapshot[]): string[] {
  return page.flatMap((stored) => {
    const editor: unknown = stored.get('editedBy');
    return typeof editor === 'string' ? [editor] : [];
  });
}

/** Never includes the text. `apps` names the request's editor, keyed by client_id as requestingApps answers. */
export function sendStatusOf(snapshot: DocumentSnapshot, apps: ReadonlyMap<string, RequestingApp>): SendStatus {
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
    ...editedOf(snapshot, apps),
  };
}

// The app that last edited the request and when; nothing for one never edited.
function editedOf(snapshot: DocumentSnapshot, apps: ReadonlyMap<string, RequestingApp>): Pick<SendStatus, 'editedBy' | 'editedAt'> {
  const editedBy = apps.get(snapshot.get('editedBy') as string);
  return editedBy === undefined ? {} : { editedBy, editedAt: isoOf(snapshot.get('editedAt') as Timestamp | undefined) };
}

/**
 * Claims a due request for the Mac app. The claim is the one place that picks the service an attempt sends through.
 * While sends are paused nothing is claimed; an attempt claimed before the pause goes ahead.
 */
export function claimSend(requestId: string): Promise<Claimed> {
  return db.runTransaction(async (transaction) => {
    const [stored, settings] = await transaction.getAll(outboxDocument(requestId), settingsDocument());
    if (stored === undefined || !isDue(stored)) return { claimed: false };
    if (sendsPausedIn(settings)) return { claimed: false, paused: true };
    transaction.update(stored.ref, { status: 'claimed', claimedAt: FieldValue.serverTimestamp(), nextAttemptAt: null, updatedAt: FieldValue.serverTimestamp() });
    const to = stored.get('to') as string;
    const attempts = storedAttempts(stored);
    const limits = limitsOf(stored);
    const service = serviceOf(to, attempts.length, limits);
    // The previous attempt's method only when it was claimed on this service: the first SMS attempt starts afresh.
    const previous = attempts.at(-1);
    const lastMethod = previous !== undefined && serviceOf(to, attempts.length - 1, limits) === service ? previous.method : null;
    return { claimed: true, to, text: stored.get('text') as string, textHash: stored.get('textHash') as string, attempt: attempts.length + 1, service, lastMethod };
  });
}

export function retryDelayMs(failedAttempts: number, { backoffBaseSeconds, backoffMaxSeconds }: Backoff): number {
  return Math.min(backoffBaseSeconds * 2 ** (failedAttempts - 1), backoffMaxSeconds) * 1_000;
}

/**
 * claimed -> sending. sendingAt (server time) restarts the lease; sendingStartedAt is the Mac's clock, which chat.db
 * dates share, so recovery can match rows against it.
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

/** Records an attempt on a sending request. Undefined when the request is not sending. */
export function recordAttempt({ requestId, ...record }: RecordAttemptInput): Promise<OutboxStatus | undefined> {
  return db.runTransaction(async (transaction) => {
    const [stored, settings, message] = await readRequest(transaction, requestId, record.outcome === 'sent' ? record.sentMessageGuid : undefined);
    if (stored?.get('status') !== 'sending') return undefined;
    return applyAttempt(transaction, { stored, settings, message }, record);
  });
}

/**
 * Recovers a request whose lease has ended. A claimed one requeues with no attempt counted (sending is marked before
 * Messages is asked). A sending one is settled by the Mac's chat.db finding, which must be for the current status;
 * no row means unconfirmed and never retried, since it may have gone out.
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

function recoveryDeclined(stored: DocumentSnapshot, madeFor: RecoverInput['status']): Extract<Recovered, { recovered: false }>['reason'] | undefined {
  const status: unknown = stored.get('status');
  if (status !== 'claimed' && status !== 'sending') return 'not_recoverable';
  if (status !== madeFor) return 'status_changed';
  const leaseStart = leaseStartMs(stored);
  if (leaseStart === undefined || leaseStart + limitsOf(stored).claimLeaseSeconds * 1_000 > Date.now()) return 'not_expired';
  return undefined;
}

export function outboxDocument(requestId: string) {
  return db.collection('outbox').doc(requestId);
}

function readRequest(transaction: Transaction, requestId: string, sentMessageGuid: string | undefined) {
  const messageRefs = sentMessageGuid === undefined ? [] : [db.collection('messages').doc(sentMessageGuid)];
  return transaction.getAll(outboxDocument(requestId), settingsDocument(), ...messageRefs);
}

type AttemptContext = { stored: DocumentSnapshot; settings: DocumentSnapshot | undefined; message: DocumentSnapshot | undefined };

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

// Unconfirmed is never retried: the message may have gone out.
function afterOutcome(n: number, { outcome, sentMessageGuid, reason }: Omit<AttemptRecord, 'attempt'>, { stored, settings, message }: AttemptContext) {
  if (outcome === 'sent') return { status: 'sent', reason: null, sentMessageGuid, sentAt: FieldValue.serverTimestamp(), ...sentOutcome(message?.data() ?? {}) };
  if (outcome === 'unconfirmed') return { status: 'unconfirmed', reason, nextAttemptAt: null };
  return afterFailure(n, reason, limitsOf(stored), ownerSettingsOf(settings));
}

const NOT_IN_FLIGHT = { sendingAt: null, sendingMethod: null, sendingStartedAt: null };

// Queried before the transaction because the Firestore emulator never answers a query inside one; stillSentAs re-reads
// each inside it. The race window is safe because only the one Mac app writes sentMessageGuid, one call at a time.
async function othersSentAs(sentMessageGuid: string, requestId: string): Promise<DocumentReference[]> {
  const sent = await db.collection('outbox').where('sentMessageGuid', '==', sentMessageGuid).limit(2).get();
  return sent.docs.filter(({ id }) => id !== requestId).map(({ ref }) => ref);
}

async function stillSentAs(transaction: Transaction, others: DocumentReference[], sentMessageGuid: string): Promise<boolean> {
  if (others.length === 0) return false;
  return (await transaction.getAll(...others)).some((other) => other.get('sentMessageGuid') === sentMessageGuid);
}

// Falls back to claimedAt for requests marked sending before sendingAt existed. Undefined means the lease never ends.
function leaseStartMs(stored: DocumentSnapshot): number | undefined {
  const start: unknown = (stored.get('status') === 'sending' ? stored.get('sendingAt') : undefined) ?? stored.get('claimedAt');
  return start instanceof Timestamp ? start.toMillis() : undefined;
}

// No row found ends the request unconfirmed (no_match), since it may have gone out.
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

const NO_SCHEDULE = { sendAt: null, localSendAt: null, timezone: null };

export function scheduleShown(stored: DocumentSnapshot): { [Field in keyof ScheduleView]: ScheduleView[Field] | null } {
  return { ...NO_SCHEDULE, ...scheduleView(storedSchedule(stored)) };
}
const NEW_REQUEST = { claimedAt: null, sendAt: null, timezone: null, attempts: [], nextAttemptAt: null, sentMessageGuid: null, ...NOT_IN_FLIGHT };

export function storedRecipient(recipient: Recipient, to: string): string {
  if (recipient.kind === 'chat') return recipient.chatGuid;
  return recipient.kind === 'handle' ? recipient.handle : to.trim();
}

function sameRequest(stored: DocumentSnapshot, fields: Record<string, string>, { sendAtMs }: Schedule): boolean {
  return Object.entries(fields).every(([field, value]) => stored.get(field) === value) && storedSchedule(stored).sendAtMs === sendAtMs;
}

export function newStatus(reason: string | null, { sendAtMs }: Schedule): OutboxStatus {
  if (reason !== null) return 'failed';
  return sendAtMs !== null && sendAtMs > Date.now() ? 'scheduled' : 'queued';
}

/** Reads sendAt in the given zone, else the owner's. Undefined when neither zone is known. */
export function scheduleOf(sendAt: string | undefined, timezone: string | undefined, settings: DocumentSnapshot | undefined): Schedule | undefined {
  if (sendAt === undefined) return { sendAtMs: null, timezone: null };
  const owner: unknown = settings?.get('data.ownerTimezone');
  const zone = canonicalTimeZone(timezone ?? (typeof owner === 'string' ? owner : ''));
  return zone === undefined ? undefined : { sendAtMs: instantOfLocal(sendAt, zone), timezone: zone };
}

export function storedSchedule(stored: DocumentSnapshot): Schedule {
  const sendAt: unknown = stored.get('sendAt');
  const timezone: unknown = stored.get('timezone');
  return sendAt instanceof Timestamp && typeof timezone === 'string' ? { sendAtMs: sendAt.toMillis(), timezone } : { sendAtMs: null, timezone: null };
}

function scheduleView({ sendAtMs, timezone }: Schedule): ScheduleView | Record<string, never> {
  if (sendAtMs === null) return {};
  return { sendAt: new Date(sendAtMs).toISOString(), localSendAt: localOfInstant(sendAtMs, timezone), timezone };
}

export function chatRefs(recipient: Recipient | undefined): DocumentReference[] {
  return recipient?.kind === 'chat' ? [db.collection('chats').doc(recipient.chatGuid)] : [];
}

export function failureOf(recipient: Recipient, chat: DocumentSnapshot | undefined): RecipientFailure | null {
  if (recipient.kind === 'invalid') return 'invalid_recipient';
  return recipient.kind === 'chat' && !chat?.exists ? 'chat_not_found' : null;
}

function newLimits(settings: DocumentSnapshot | undefined): Limits {
  const { maxAttempts, imessageAttemptsBeforeSms } = ownerSettingsOf(settings);
  return { maxAttempts, imessageAttemptsBeforeSms, claimLeaseSeconds: limitsOf(settings, 'data.').claimLeaseSeconds };
}

// prefix is "data." for system/settings, "" for a request's own copy.
function limitsOf(document: DocumentSnapshot | undefined, prefix = ''): Limits {
  const limit = (field: keyof Limits): [keyof Limits, number] => {
    const value: unknown = document?.get(`${prefix}${field}`);
    return [field, typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : DEFAULT_LIMITS[field]];
  };
  return Object.fromEntries((Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]).map(limit)) as Limits;
}

export function storedAttempts(stored: DocumentSnapshot): StoredAttempt[] {
  return (stored.get('attempts') as StoredAttempt[] | undefined) ?? [];
}

function isDue(stored: DocumentSnapshot): boolean {
  const status: unknown = stored.get('status');
  if (status === 'queued') return true;
  const field = typeof status === 'string' ? DUE_AT[status] : undefined;
  const dueAt: unknown = field === undefined ? undefined : stored.get(field);
  return dueAt instanceof Timestamp && dueAt.toMillis() <= Date.now();
}

const DUE_AT: Partial<Record<string, string>> = { retry_wait: 'nextAttemptAt', scheduled: 'sendAt' };

// Every stored attempt of a claimable request failed, so counting all of them is right and the switch to SMS is one-way.
function serviceOf(to: string, failedAttempts: number, { imessageAttemptsBeforeSms }: Limits): SendService {
  const recipient = normalizeRecipient(to);
  const phone = recipient.kind === 'handle' && !recipient.handle.includes('@');
  return phone && failedAttempts >= imessageAttemptsBeforeSms ? 'SMS' : 'iMessage';
}

function afterFailure(n: number, reason: string | undefined, { maxAttempts }: Limits, backoff: Backoff) {
  if (n >= maxAttempts) return { status: 'failed', reason: ATTEMPTS_EXHAUSTED, nextAttemptAt: null };
  return { status: 'retry_wait', reason, nextAttemptAt: Timestamp.fromMillis(Date.now() + retryDelayMs(n, backoff)) };
}
