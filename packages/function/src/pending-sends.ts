// Pending sends (F017): the owner's and agents' side of an open send request, beside outbox-store.ts (which owns its
// creation and every transition the Mac app makes) and built on that module's helpers. A list of the open requests
// (scheduled, queued, claimed, sending, retry_wait), oldest due first, each with its text: it is the owner's own request,
// and reviewing it is the point (a status read still never carries the text). An edit of a request's text, recipient or
// time, only while it is scheduled or queued; a cancel (-> cancelled) only while it is scheduled, queued or in retry_wait,
// never once the Mac app has claimed it. Each runs in a transaction that reads the request first, so a claim and an edit
// or cancel settle in the order they commit: a claim never takes a cancelled request, and once claimed a request's edit
// or cancel is refused. Any other change is refused, never thrown: the answer names the request's status, a reason code
// and a fixed message (composed here only) that quotes nothing of the request or the input. F025: an edit's new
// recipient is read in the owner's default phone region, as a create's is. Each request names the app that created it as
// the send history does (connected-apps.ts's requestingApps, one read per answer: the raw client_id never leaves the
// bridge). Only the client that created a request, or the Mac app (the owner's), may edit or cancel it: any other is
// refused as other_app before its status is looked at, and the list shows it may not. Nothing here logs.
import { FieldValue, Timestamp, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { normalizeRecipient, textHash, type OutboxStatus, type Recipient } from './api-contract.js';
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
  type RecipientFailure,
  type Schedule,
  type ScheduleView,
} from './outbox-store.js';
import type { Context, EditSendInput, ListPendingInput } from './router.js';
import { ownerSettingsOf } from './settings.js';

/** The statuses of a request still open: the Mac may yet send it. */
type PendingStatus = 'scheduled' | 'queued' | 'claimed' | 'sending' | 'retry_wait';
/**
 * One open request, as the list (and an edit) answers it: its recipient as stored, its text, status, the app that created
 * it (as the send history names it), times (ISO, null until reached), its last failure's reason, how many attempts it
 * had (a count only), its schedule (all null to send now), and whether the requester may edit or cancel it now.
 */
type PendingSend = {
  requestId: string;
  to: string;
  text: string;
  status: PendingStatus;
  requestedBy: RequestingApp;
  createdAt: string | null;
  updatedAt: string | null;
  nextAttemptAt: string | null;
  reason: string | null;
  attempts: number;
  canEdit: boolean;
  canCancel: boolean;
} & { [Field in keyof ScheduleView]: ScheduleView[Field] | null };
/** A page of the open requests, oldest due first, and whether more are open. */
export type PendingSends = { sends: PendingSend[]; hasMore: boolean };
/**
 * Why an edit or cancel was refused: another app created the request, its status does not allow it, or (an edit's) new
 * recipient cannot be sent to.
 */
type RefusalReason = 'other_app' | 'already_sending' | 'waiting_to_retry' | 'already_sent' | 'already_failed' | 'maybe_sent' | 'already_cancelled' | RecipientFailure;
/** Who is listing, editing or cancelling: their client, and whether it is the Mac app. */
type Requester = Pick<Context, 'clientId' | 'macApp'>;
/** A refused edit or cancel: nothing changed. */
export type Refusal = { changed: false; requestId: string; status: OutboxStatus; reason: RefusalReason; message: string };
export type EditAnswer = { changed: true; send: PendingSend } | Refusal;
export type CancelAnswer = { changed: true; requestId: string; status: 'cancelled' } | Refusal;

type Action = 'edit' | 'cancel';
type ClosedStatus = Exclude<OutboxStatus, 'scheduled' | 'queued'>;

const OPEN_STATUSES: readonly PendingStatus[] = ['scheduled', 'queued', 'claimed', 'sending', 'retry_wait'];
const EDITABLE: ReadonlySet<unknown> = new Set(['scheduled', 'queued']);
const CANCELLABLE: ReadonlySet<unknown> = new Set(['scheduled', 'queued', 'retry_wait']);
// Why a request in this status can no longer be edited (or, but for retry_wait, cancelled).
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
// Each refusal's message: the action, the cause and, where there is one, what to do instead; never any input.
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
// The message of a refusal with no message of its own for its action (none is made).
const NOT_CHANGED = 'This send wasn’t changed.';
// What an edit's transaction settled: the request's fields changed, or why not.
const EDITED = 'edited';

/**
 * The open requests, oldest due first (by sendAt, nextAttemptAt or else createdAt; ties by createdAt, then requestId),
 * each saying whether this requester may edit or cancel it now.
 */
export async function listPendingSends({ limit }: ListPendingInput, requester: Requester): Promise<PendingSends> {
  const open = await db.collection('outbox').where('status', 'in', OPEN_STATUSES).get();
  const due = open.docs.map((stored) => ({ stored, at: [dueAtMs(stored), timeMs(stored, 'createdAt')] }));
  due.sort((a, b) => (a.at[0] ?? 0) - (b.at[0] ?? 0) || (a.at[1] ?? 0) - (b.at[1] ?? 0) || a.stored.id.localeCompare(b.stored.id));
  return { sends: await pendingSendsOf(due.slice(0, limit).map(({ stored }) => stored), requester), hasMore: due.length > limit };
}

/**
 * Edits a scheduled or queued request's recipient, text or time, as given: a sendAt of null sends it now; a local
 * date-time is read in the given zone, else the request's own, else the owner's, and makes it scheduled while ahead,
 * else queued. Records who edited it and when, and answers it as the list does. Refused for any other status, and for a
 * recipient that is no handle or stored chat (read in the owner's default phone region, F025), and for a requester that
 * may not change it. NO_TIMEZONE when a sendAt has no zone to be read in; undefined when no request has this requestId.
 */
export async function editSend(input: EditSendInput, requester: Requester): Promise<EditAnswer | typeof NO_TIMEZONE | undefined> {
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
    transaction.update(ref, { ...fields, ...textFields, ...timing, editedAt: FieldValue.serverTimestamp(), editedBy: requester.clientId, updatedAt: FieldValue.serverTimestamp() });
    return EDITED;
  });
  if (settled !== EDITED) return settled;
  const [send] = await pendingSendsOf([await ref.get()], requester);
  return { changed: true, send: send as PendingSend };
}

/**
 * Cancels a scheduled, queued or retry_wait request (-> cancelled; a retry's last reason kept), recording who cancelled
 * it and when. Refused for a requester that may not change it and for any other status; undefined when no request has
 * this requestId.
 */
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

// An edit's new text and its hash, as given (none without one); the hash is made before the transaction, as a
// create's is.
async function editedText({ text }: EditSendInput): Promise<Record<string, string>> {
  return text === undefined ? {} : { text, textHash: await textHash(text) };
}

// An edit's new recipient, read in the owner's default phone region (to check before it is stored), and the field it
// stores; none without one.
function editedRecipient({ to }: EditSendInput, settings: DocumentSnapshot | undefined): { recipient: Recipient | undefined; fields: Record<string, string> } {
  if (to === undefined) return { recipient: undefined, fields: {} };
  const recipient = normalizeRecipient(to, ownerSettingsOf(settings).defaultPhoneRegion);
  return { recipient, fields: { to: storedRecipient(recipient, to) } };
}

// Why the edit of the stored request is refused: another app's request, its status, or a new recipient that is no handle
// or stored chat; undefined when it is not.
function editRefusal(stored: DocumentSnapshot, requester: Requester, recipient: Recipient | undefined, chat: DocumentSnapshot | undefined): Refusal | undefined {
  if (!mayChange(stored, requester)) return refusal('edit', stored, 'other_app');
  if (!EDITABLE.has(stored.get('status'))) return statusRefusal('edit', stored);
  const failure = recipient === undefined ? null : failureOf(recipient, chat);
  return failure === null ? undefined : refusal('edit', stored, failure);
}

// The stored request's new time and status for an edit's sendAt: unchanged without one; none (send now) for null; else
// read in the edit's zone, the request's own or the owner's (undefined with none of them).
function retimed({ sendAt, timezone }: EditSendInput, stored: DocumentSnapshot, settings: DocumentSnapshot | undefined) {
  if (sendAt === undefined) return {};
  const zone = timezone ?? storedSchedule(stored).timezone ?? undefined;
  const schedule: Schedule | undefined = sendAt === null ? scheduleOf(undefined, undefined, settings) : scheduleOf(sendAt, zone, settings);
  if (schedule === undefined) return undefined;
  const at = schedule.sendAtMs === null ? null : Timestamp.fromMillis(schedule.sendAtMs);
  return { status: newStatus(null, schedule), sendAt: at, timezone: schedule.timezone };
}

// The refusal of this action on a request whose status does not allow it.
function statusRefusal(action: Action, stored: DocumentSnapshot): Refusal {
  return refusal(action, stored, STATUS_REASONS[stored.get('status') as ClosedStatus]);
}

function refusal(action: Action, stored: DocumentSnapshot, reason: RefusalReason): Refusal {
  return { changed: false, requestId: stored.id, status: stored.get('status') as OutboxStatus, reason, message: MESSAGES[action][reason] ?? NOT_CHANGED };
}

// Whether the requester may edit or cancel the stored request: the Mac app any, another client only those it created.
function mayChange(stored: DocumentSnapshot, { clientId, macApp }: Requester): boolean {
  return macApp || stored.get('createdBy') === clientId;
}

// The open requests as the list answers them to this requester, their creators' apps read in one call.
async function pendingSendsOf(page: DocumentSnapshot[], requester: Requester): Promise<PendingSend[]> {
  const creatorOf = (stored: DocumentSnapshot) => stored.get('createdBy') as string;
  const apps = await requestingApps(db, page.map(creatorOf));
  return page.map((stored) => pendingSendOf(stored, apps.get(creatorOf(stored)) as RequestingApp, mayChange(stored, requester)));
}

function pendingSendOf(stored: DocumentSnapshot, requestedBy: RequestingApp, changeable: boolean): PendingSend {
  const status = stored.get('status') as PendingStatus;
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

// When the open request goes out, epoch ms: a scheduled one at its sendAt, a retry at its nextAttemptAt, any other in the
// order it was created.
function dueAtMs(stored: DocumentSnapshot): number | undefined {
  const status: unknown = stored.get('status');
  if (status === 'scheduled') return timeMs(stored, 'sendAt');
  return timeMs(stored, status === 'retry_wait' ? 'nextAttemptAt' : 'createdAt');
}

function timeMs(stored: DocumentSnapshot, field: string): number | undefined {
  const value: unknown = stored.get(field);
  return value instanceof Timestamp ? value.toMillis() : undefined;
}
