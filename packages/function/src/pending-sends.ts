// Listing, editing and cancelling open send requests; outbox-store.ts owns creation and the Mac app's transitions.
// Each change runs in a transaction that reads the request first, so it never races a claim. Only the creating client
// or the Mac app may change a request. Refusals carry a fixed message that quotes no input. Nothing here logs.
import { FieldValue, Timestamp, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { normalizeRecipient, OPEN_STATUSES, textHash, type OpenStatus, type OutboxStatus, type Recipient } from './api-contract.js';
import { requestingApps, type RequestingApp } from './connected-apps.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { settingsDocument } from './message-store.js';
import {
  chatRefs,
  failureOf,
  newStatus,
  NO_TIMEZONE,
  outboxDocument,
  scheduleOf,
  scheduleShown,
  storedAttempts,
  storedRecipient,
  storedSchedule,
  type AskedBy,
  type RecipientFailure,
  type Schedule,
  type ScheduleView,
} from './outbox-store.js';
import type { Context, EditSendInput, ListPendingInput } from './router.js';
import { ownerSettingsOf } from './settings.js';

/**
 * One open request. Unlike a status read it carries the text: it is the owner's own request, and reviewing it is the
 * point. Times are ISO, null until reached; schedule fields are all null to send now.
 */
type PendingSend = {
  requestId: string;
  to: string;
  text: string;
  status: OpenStatus;
  requestedBy: RequestingApp;
  createdAt: string | null;
  updatedAt: string | null;
  nextAttemptAt: string | null;
  reason: string | null;
  attempts: number;
  canEdit: boolean;
  canCancel: boolean;
} & { [Field in keyof ScheduleView]: ScheduleView[Field] | null };
/** Oldest due first. */
export type PendingSends = { sends: PendingSend[]; hasMore: boolean };
type RefusalReason = 'other_app' | 'already_sending' | 'waiting_to_retry' | 'already_sent' | 'already_failed' | 'maybe_sent' | 'already_cancelled' | RecipientFailure;
type Requester = Pick<Context, 'clientId' | 'macApp'>;
export type Refusal = { changed: false; requestId: string; status: OutboxStatus; reason: RefusalReason; message: string };
export type EditAnswer = { changed: true; send: PendingSend } | Refusal;
export type CancelAnswer = { changed: true; requestId: string; status: 'cancelled' } | Refusal;

type Action = 'edit' | 'cancel';
type ClosedStatus = Exclude<OutboxStatus, 'scheduled' | 'queued'>;

const EDITABLE: ReadonlySet<unknown> = new Set(['scheduled', 'queued']);
const CANCELLABLE: ReadonlySet<unknown> = new Set(['scheduled', 'queued', 'retry_wait']);
// Why a request in this status can no longer be edited (or, except retry_wait, cancelled).
const STATUS_REASONS: Readonly<Record<ClosedStatus, RefusalReason>> = {
  claimed: 'already_sending',
  sending: 'already_sending',
  retry_wait: 'waiting_to_retry',
  sent: 'already_sent',
  delivered: 'already_sent',
  failed: 'already_failed',
  unconfirmed: 'maybe_sent',
  cancelled: 'already_cancelled',
};
// Fixed text only: never quotes the request or the input.
const MESSAGES: Readonly<Record<Action, Readonly<Partial<Record<RefusalReason, string>>>>> = {
  edit: {
    other_app: 'This send can’t be edited: another app queued it. Only that app, or the owner in the Mac app, can change it.',
    already_sending: 'This send can’t be edited: the Mac is sending it now.',
    waiting_to_retry: 'This send can’t be edited while it waits to retry. Cancel it and send a new one instead.',
    already_sent: 'This send can’t be edited: it was already sent.',
    already_failed: 'This send can’t be edited: it failed. Send a new one instead.',
    maybe_sent: 'This send can’t be edited: it may have been sent. Check Messages before sending it again.',
    already_cancelled: 'This send can’t be edited: it was cancelled. Send a new one instead.',
    invalid_recipient: 'This send wasn’t edited: that recipient isn’t a valid phone number, email or chat.',
    chat_not_found: 'This send wasn’t edited: that chat isn’t in the cloud copy.',
  },
  cancel: {
    other_app: 'This send can’t be cancelled: another app queued it. Only that app, or the owner in the Mac app, can cancel it.',
    already_sending: 'This send can’t be cancelled: the Mac is sending it now.',
    already_sent: 'This send can’t be cancelled: it was already sent.',
    already_failed: 'This send can’t be cancelled: it already failed.',
    maybe_sent: 'This send can’t be cancelled: it may have been sent. Check Messages.',
    already_cancelled: 'This send can’t be cancelled: it was already cancelled.',
  },
};
const NOT_CHANGED = 'This send wasn’t changed.';
const EDITED = 'edited';

/** Oldest due first (sendAt, nextAttemptAt or else createdAt; ties by createdAt, then requestId). */
export async function listPendingSends({ limit }: ListPendingInput, requester: Requester): Promise<PendingSends> {
  const open = await db.collection('outbox').where('status', 'in', OPEN_STATUSES).get();
  const due = open.docs.map((stored) => ({ stored, at: [dueAtMs(stored), timeMs(stored, 'createdAt')] }));
  due.sort((a, b) => (a.at[0] ?? 0) - (b.at[0] ?? 0) || (a.at[1] ?? 0) - (b.at[1] ?? 0) || a.stored.id.localeCompare(b.stored.id));
  return { sends: await pendingSendsOf(due.slice(0, limit).map(({ stored }) => stored), requester), hasMore: due.length > limit };
}

/**
 * Edits a scheduled or queued request. A null sendAt sends now; a local one is read in the given zone, else the
 * request's, else the owner's. A new recipient or text from any client but the Mac app replaces the stored askedBy with
 * `askedBy()`, run after every refusal, so a refused edit or an unknown request never reaches it. NO_TIMEZONE when
 * there is no zone; undefined for an unknown requestId.
 */
export async function editSend(input: EditSendInput, requester: Requester, askedBy: () => Promise<AskedBy>): Promise<EditAnswer | typeof NO_TIMEZONE | undefined> {
  const textFields = await editedText(input);
  const ref = outboxDocument(input.requestId);
  const settled = await db.runTransaction(async (transaction) => {
    // A chat's GUID reads the same in every region, so its chat is read with the settings.
    const [stored, settings, chat] = await transaction.getAll(ref, settingsDocument(), ...chatRefs(input.to === undefined ? undefined : normalizeRecipient(input.to)));
    if (!stored?.exists) return undefined;
    const { recipient, fields } = editedRecipient(input, settings);
    const refused = editRefusal(stored, requester, recipient, chat);
    if (refused !== undefined) return refused;
    const timing = retimed(input, stored, settings);
    if (timing === undefined) return NO_TIMEZONE;
    const reasked = needsAskedBy(input, requester) ? { askedBy: await askedBy() } : {};
    transaction.update(ref, { ...fields, ...textFields, ...timing, ...reasked, editedAt: FieldValue.serverTimestamp(), editedBy: requester.clientId, updatedAt: FieldValue.serverTimestamp() });
    return EDITED;
  });
  if (settled !== EDITED) return settled;
  const [send] = await pendingSendsOf([await ref.get()], requester);
  return { changed: true, send: send as PendingSend };
}

/** Cancels a scheduled, queued or retry_wait request, never a claimed one; a retry's last reason is kept. */
export function cancelSend(requestId: string, requester: Requester): Promise<CancelAnswer | undefined> {
  return db.runTransaction(async (transaction: Transaction) => {
    const stored = await transaction.get(outboxDocument(requestId));
    if (!stored.exists) return undefined;
    if (!mayChange(stored, requester)) return refusal('cancel', stored, 'other_app');
    if (!CANCELLABLE.has(stored.get('status'))) return statusRefusal('cancel', stored);
    const cancelled = { status: 'cancelled', nextAttemptAt: null, cancelledAt: FieldValue.serverTimestamp(), cancelledBy: requester.clientId };
    transaction.update(stored.ref, { ...cancelled, updatedAt: FieldValue.serverTimestamp() });
    return { changed: true, requestId, status: 'cancelled' };
  });
}

// Hashed before the transaction, as a create's text is.
async function editedText({ text }: EditSendInput): Promise<Record<string, string>> {
  return text === undefined ? {} : { text, textHash: await textHash(text) };
}

// Read in the owner's default phone region, as a create's recipient is.
function editedRecipient({ to }: EditSendInput, settings: DocumentSnapshot | undefined): { recipient: Recipient | undefined; fields: Record<string, string> } {
  if (to === undefined) return { recipient: undefined, fields: {} };
  const recipient = normalizeRecipient(to, ownerSettingsOf(settings).defaultPhoneRegion);
  return { recipient, fields: { to: storedRecipient(recipient, to) } };
}

// other_app is checked before the status; a new recipient must be a handle or a stored chat.
function editRefusal(stored: DocumentSnapshot, requester: Requester, recipient: Recipient | undefined, chat: DocumentSnapshot | undefined): Refusal | undefined {
  if (!mayChange(stored, requester)) return refusal('edit', stored, 'other_app');
  if (!EDITABLE.has(stored.get('status'))) return statusRefusal('edit', stored);
  const failure = recipient === undefined ? null : failureOf(recipient, chat);
  return failure === null ? undefined : refusal('edit', stored, failure);
}

// A future sendAt makes the request scheduled, a past or null one queued; undefined when no zone is known.
function retimed({ sendAt, timezone }: EditSendInput, stored: DocumentSnapshot, settings: DocumentSnapshot | undefined) {
  if (sendAt === undefined) return {};
  const zone = timezone ?? storedSchedule(stored).timezone ?? undefined;
  const schedule: Schedule | undefined = sendAt === null ? scheduleOf(undefined, undefined, settings) : scheduleOf(sendAt, zone, settings);
  if (schedule === undefined) return undefined;
  const at = schedule.sendAtMs === null ? null : Timestamp.fromMillis(schedule.sendAtMs);
  return { status: newStatus(null, schedule), sendAt: at, timezone: schedule.timezone };
}

function statusRefusal(action: Action, stored: DocumentSnapshot): Refusal {
  return refusal(action, stored, STATUS_REASONS[stored.get('status') as ClosedStatus]);
}

function refusal(action: Action, stored: DocumentSnapshot, reason: RefusalReason): Refusal {
  return { changed: false, requestId: stored.id, status: stored.get('status') as OutboxStatus, reason, message: MESSAGES[action][reason] ?? NOT_CHANGED };
}

// Who or what is sent changes only on a new askedBy, except from the Mac app (the owner, in its panel).
function needsAskedBy({ to, text }: EditSendInput, { macApp }: Requester): boolean {
  return !macApp && (to !== undefined || text !== undefined);
}

// The Mac app may change any request; another client only those it created.
function mayChange(stored: DocumentSnapshot, { clientId, macApp }: Requester): boolean {
  return macApp || stored.get('createdBy') === clientId;
}

// Creators' apps are read in one call; the raw client_id never leaves the bridge.
async function pendingSendsOf(page: DocumentSnapshot[], requester: Requester): Promise<PendingSend[]> {
  const creatorOf = (stored: DocumentSnapshot) => stored.get('createdBy') as string;
  const apps = await requestingApps(db, page.map(creatorOf));
  return page.map((stored) => pendingSendOf(stored, apps.get(creatorOf(stored)) as RequestingApp, mayChange(stored, requester)));
}

function pendingSendOf(stored: DocumentSnapshot, requestedBy: RequestingApp, changeable: boolean): PendingSend {
  const status = stored.get('status') as OpenStatus;
  const time = (field: string) => isoOf(stored.get(field) as Timestamp | null | undefined);
  return {
    requestId: stored.id,
    to: stored.get('to') as string,
    text: stored.get('text') as string,
    status,
    requestedBy,
    createdAt: time('createdAt'),
    updatedAt: time('updatedAt'),
    nextAttemptAt: time('nextAttemptAt'),
    reason: (stored.get('reason') as string | null | undefined) ?? null,
    attempts: storedAttempts(stored).length,
    ...scheduleShown(stored),
    canEdit: changeable && EDITABLE.has(status),
    canCancel: changeable && CANCELLABLE.has(status),
  };
}

// Scheduled: sendAt; retry_wait: nextAttemptAt; otherwise createdAt.
function dueAtMs(stored: DocumentSnapshot): number | undefined {
  const status: unknown = stored.get('status');
  if (status === 'scheduled') return timeMs(stored, 'sendAt');
  return timeMs(stored, status === 'retry_wait' ? 'nextAttemptAt' : 'createdAt');
}

function timeMs(stored: DocumentSnapshot, field: string): number | undefined {
  const value: unknown = stored.get(field);
  return value instanceof Timestamp ? value.toMillis() : undefined;
}
