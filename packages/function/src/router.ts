// The bridge's tRPC router, mounted at /trpc behind the Mac app's bearer and API-version checks (index.ts). Errors carry
// only their code, never the input. Only the Mac app syncs, sends, and changes settings or the trusted list (macAppProcedure).
// Logs carry ids, statuses and the client, never a recipient, text, name, phone number or email.
import type { AuthInfo } from '@modelcontextprotocol/server';
import { initTRPC, TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  isDocumentId,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_CAPTION_LENGTH,
  MAX_EMOJI_LENGTH,
  MAX_HANDLE_LENGTH,
  MAX_MESSAGES_PER_CALL,
  MAX_MIME_TYPE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PARTICIPANTS,
  MAX_SEND_TEXT_LENGTH,
  MAX_TEXT_LENGTH,
  REACTION_TYPES,
  type ConnectedApp,
  type OutboxStatus,
} from './api-contract.js';
import { connectedApps, revokeConnectedApp } from './connected-apps.js';
import { db } from './firebase.js';
import { clientRef, isClientRecordId } from './oauth/clients.js';
import { CURSOR_PATTERN, listChats, messagesSince, readThread } from './message-reads.js';
import { searchChats, searchMessages } from './message-search.js';
import { storeMessages, wipeCloudCopy, type Stored } from './message-store.js';
import { isTimeZone, LOCAL_DATE_TIME, wallClockMs } from './local-time.js';
import { claimSend, createSend, markSending, NO_TIMEZONE, recordAttempt, recoverSend, sendStatus, setOwnerTimezone, type AskedBy } from './outbox-store.js';
import { cancelSend, editSend, listPendingSends } from './pending-sends.js';
import { sendHistory } from './send-history.js';
import { sendPause, setSendPause } from './send-pause.js';
import { getOwnerSettings, updateOwnerSettings } from './settings.js';
import {
  addTrustedPerson,
  listTrustedPeople,
  removeTrustedPerson,
  trustedAuthorOf,
  trustedEmail,
  updateTrustedPerson,
  type TrustedPersonAnswer,
  type TrustedPersonRefusal,
} from './trusted-people.js';

/** Who made the call: the verified access token's owner UID and OAuth client, and whether that client is the Mac app. */
export type Context = { uid: string; clientId: string; macApp: boolean };
export type PushMessagesInput = z.infer<typeof pushMessagesInput>;
export type SyncedMessage = PushMessagesInput['messages'][number];
export type SyncedChat = PushMessagesInput['chats'][number];
export type SyncedAttachment = NonNullable<SyncedMessage['attachments']>[number];
export type SyncedUpdate = NonNullable<PushMessagesInput['updates']>[number];
export type SyncedReaction = NonNullable<PushMessagesInput['reactions']>[number];
export type ListChatsInput = z.infer<typeof listChatsInput>;
export type ReadThreadInput = z.infer<typeof readThreadInput>;
export type SearchMessagesInput = z.infer<typeof searchMessagesInput>;
export type SearchChatsInput = z.infer<typeof searchChatsInput>;
export type MessagesSinceInput = z.infer<typeof messagesSinceInput>;
export type CreateSendInput = z.infer<typeof createSendInput>;
export type RecordAttemptInput = z.infer<typeof recordAttemptInput>;
export type MarkSendingInput = z.infer<typeof markSendingInput>;
export type RecoverInput = z.infer<typeof recoverInput>;
export type ListPendingInput = z.infer<typeof listPendingInput>;
export type EditSendInput = z.infer<typeof editSendInput>;
export type SendHistoryInput = z.infer<typeof sendHistoryInput>;
export type SettingsPatchInput = z.infer<typeof settingsPatchInput>;
export type TrustedPersonInput = z.infer<typeof trustedPersonInput>;
export type UpdateTrustedPersonInput = z.infer<typeof updateTrustedPersonInput>;
/** What sync.pushMessages answers: counts only (message-store.ts's Stored). */
export type PushMessagesResult = Stored;
/** What sync.wipe answers: the documents this call deleted, and whether the cloud copy is empty now. */
export type WipeResult = { deleted: number; done: boolean };
/** What apps.list answers: the owner's connected apps, the caller marked. */
export type ConnectedAppsResult = { apps: ConnectedApp[] };
/** What apps.revoke answers: the revoked app's record id, and whether it was the caller's own. */
export type RevokedApp = { revoked: string; isThisCaller: boolean };

// A string within a limit in UTF-16 code units (String.length), as api-contract.ts and the app measure it: zod's max
// counts code points, which lets a string of astral characters through at up to twice the limit.
const utf16Max = (max: number) => z.string().refine((value) => value.length <= max);
// Firestore document ids: within the UTF-8 byte limit, never a path separator.
const documentId = z.string().refine(isDocumentId);
const handle = utf16Max(MAX_HANDLE_LENGTH).refine((value) => value.length > 0);
const name = utf16Max(MAX_NAME_LENGTH).nullable();
const service = z.enum(['iMessage', 'SMS', 'MMS', 'RCS']);
// Times are epoch milliseconds; null when chat.db has none.
const time = z.number().int().nonnegative();
const epochMs = time.nullable();
const text = utf16Max(MAX_TEXT_LENGTH).nullable();
// A message's attachment: name and MIME type are null when chat.db has none; a caption only when the Mac made one.
const attachment = z.object({
  guid: documentId,
  name,
  mimeType: utf16Max(MAX_MIME_TYPE_LENGTH).nullable(),
  caption: utf16Max(MAX_CAPTION_LENGTH)
    .refine((caption) => caption.length > 0)
    .optional(),
});
const message = z.object({
  messageGuid: documentId,
  chatGuid: documentId,
  rowid: z.number().int().positive(),
  isFromMe: z.boolean(),
  senderHandle: handle.nullable(),
  senderName: name,
  service,
  text,
  isOtp: z.boolean(),
  sentAt: epochMs,
  deliveredAt: epochMs,
  readAt: epochMs,
  editedAt: epochMs.optional(),
  retractedAt: epochMs.optional(),
  // The Messages ID of the message an inline reply answers; set once, at insert, and never updated.
  replyToGuid: documentId.nullable().optional(),
  error: z.number().int(),
  // Only when it has any; its text stays the body, within MAX_TEXT_LENGTH.
  attachments: z.array(attachment).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
});
const chat = z.object({
  chatGuid: documentId,
  service,
  isGroup: z.boolean(),
  displayName: name,
  participants: z.array(z.object({ handle, name })).max(MAX_PARTICIPANTS),
  participantHandles: z.array(handle).max(MAX_PARTICIPANTS),
  lastMessageAt: epochMs,
});
// A stored message's changed state, at least one field. An unsend carries no editedAt, and nothing clears a stored
// editedAt, retractedAt, deliveredAt or readAt.
const update = z
  .object({
    messageGuid: documentId,
    text: text.optional(),
    isOtp: z.boolean().optional(),
    editedAt: time.optional(),
    retractedAt: time.optional(),
    deliveredAt: time.optional(),
    readAt: time.optional(),
  })
  .refine(({ messageGuid: _id, ...fields }) => Object.values(fields).some((value) => value !== undefined));
// A tapback on a stored message: `from` is "me" for the owner, else a handle; an emoji only (and always) for the emoji
// type; `removed` takes back its sender's tapback of that type (and emoji).
const reaction = z
  .object({
    messageGuid: documentId,
    from: handle,
    type: z.enum(REACTION_TYPES),
    emoji: utf16Max(MAX_EMOJI_LENGTH)
      .refine((emoji) => emoji.length > 0)
      .optional(),
    at: time,
    removed: z.literal(true).optional(),
  })
  .refine(({ type, emoji }) => (type === 'emoji') === (emoji !== undefined));
// A call carries at least one item, and at most MAX_MESSAGES_PER_CALL of every kind together.
const pushMessagesInput = z
  .object({
    messages: z.array(message).max(MAX_MESSAGES_PER_CALL).default([]),
    updates: z.array(update).max(MAX_MESSAGES_PER_CALL).optional(),
    reactions: z.array(reaction).max(MAX_MESSAGES_PER_CALL).optional(),
    chats: z.array(chat).max(MAX_MESSAGES_PER_CALL),
    // True when the Mac couldn't read its Contacts for this call, so its null names are unknown (absent: false).
    namesUnknown: z.boolean().optional(),
  })
  .refine(({ messages, updates = [], reactions = [] }) => {
    const items = messages.length + updates.length + reactions.length;
    return items > 0 && items <= MAX_MESSAGES_PER_CALL;
  });

// Read page sizes: the max, and the default when the call asks for none.
const MAX_CHATS_PER_PAGE = 50;
const CHATS_PER_PAGE = 20;
const MAX_MESSAGES_PER_PAGE = 100;
const MESSAGES_PER_PAGE = 50;
const pageSize = (max: number, size: number) => z.number().int().min(1).max(max).default(size);
// `person` keeps only the chats that handle is in; `before` is the previous page's nextBefore.
export const listChatsInput = z.object({ person: handle.optional(), limit: pageSize(MAX_CHATS_PER_PAGE, CHATS_PER_PAGE), before: documentId.optional() });
// A chat's thread, newest page first: the page before the message `before` (the previous page's nextBefore).
export const readThreadInput = z.object({ chatGuid: documentId, limit: pageSize(MAX_MESSAGES_PER_PAGE, MESSAGES_PER_PAGE), before: documentId.optional() });
// The page after `cursor` (a previous call's), or a starting cursor without one.
export const messagesSinceInput = z.object({ cursor: z.string().regex(CURSOR_PATTERN).optional(), limit: pageSize(MAX_MESSAGES_PER_PAGE, MESSAGES_PER_PAGE) });

// A search query needs a word in it; hit counts are the max per call and the default.
const MAX_MESSAGE_QUERY_LENGTH = 500;
const MAX_CHAT_QUERY_LENGTH = 200;
const MAX_MESSAGE_HITS = 50;
const MESSAGE_HITS = 20;
const MAX_CHAT_HITS = 20;
const CHAT_HITS = 10;
const searchQuery = (max: number) => utf16Max(max).refine((query) => query.trim().length > 0);
const sentTime = z.iso.datetime({ offset: true });
// Optional filters: a chat, a sender handle, and a sent-time window [after, before).
export const searchMessagesInput = z
  .object({
    query: searchQuery(MAX_MESSAGE_QUERY_LENGTH),
    chatGuid: documentId.optional(),
    person: handle.optional(),
    after: sentTime.optional(),
    before: sentTime.optional(),
    limit: pageSize(MAX_MESSAGE_HITS, MESSAGE_HITS),
  })
  .refine(({ after, before }) => after === undefined || before === undefined || Date.parse(after) < Date.parse(before));
// The chats whose name has the query's words, most recently active first.
export const searchChatsInput = z.object({ query: searchQuery(MAX_CHAT_QUERY_LENGTH), limit: pageSize(MAX_CHAT_HITS, CHAT_HITS) });

// A send's requestId is the caller's UUID, so a retry never sends twice. An attempt's error and a failure's reason are
// short, non-sensitive codes or notes.
const MAX_RECIPIENT_LENGTH = 1_000;
const MAX_REASON_LENGTH = 200;
export const sendRequestInput = z.object({ requestId: z.uuid() });
const note = utf16Max(MAX_REASON_LENGTH).refine((value) => value.length > 0);
// When to send: a local date-time with no offset that names a real time, read in an IANA zone.
const MAX_TIMEZONE_LENGTH = 100;
const timeZone = utf16Max(MAX_TIMEZONE_LENGTH).refine(isTimeZone);
// A send's recipient, text and time, as a create takes them and an edit changes them.
const recipient = utf16Max(MAX_RECIPIENT_LENGTH).refine((to) => to.trim().length > 0);
const sendText = utf16Max(MAX_SEND_TEXT_LENGTH).refine((body) => body.trim().length > 0);
const localDateTime = z
  .string()
  .regex(LOCAL_DATE_TIME)
  .refine((local) => wallClockMs(local) !== undefined);
// Who asked for a send (required): the owner, or a trusted person's stored message, which outbox.create checks.
const askedBy = z.discriminatedUnion('kind', [z.object({ kind: z.literal('owner') }), z.object({ kind: z.literal('trusted_message'), messageGuid: documentId })]);
// A send's fields; the MCP tool takes them with its requestId optional (zod refuses .partial() once refined).
export const createSendFields = sendRequestInput.extend({ to: recipient, text: sendText, sendAt: localDateTime.optional(), timezone: timeZone.optional(), askedBy });
// A zone is only ever given with a sendAt.
const createSendInput = createSendFields.refine(({ sendAt, timezone }) => timezone === undefined || sendAt !== undefined);
// The open requests, oldest due first.
const MAX_PENDING_PER_PAGE = 100;
const PENDING_PER_PAGE = 50;
export const listPendingInput = z.object({ limit: pageSize(MAX_PENDING_PER_PAGE, PENDING_PER_PAGE) });
// The send history, newest first; `before` is the previous page's last requestId.
const MAX_HISTORY_PER_PAGE = 100;
const HISTORY_PER_PAGE = 50;
export const sendHistoryInput = z.object({ limit: pageSize(MAX_HISTORY_PER_PAGE, HISTORY_PER_PAGE), before: sendRequestInput.shape.requestId.optional() });
// An edit's fields, each only when changed; a sendAt of null sends it now, and askedBy names who asked for a new
// recipient or text. The MCP tool takes them unrefined; the procedure requires at least one change, and a zone only
// with a local sendAt.
export const editSendFields = sendRequestInput.extend({
  to: recipient.optional(),
  text: sendText.optional(),
  sendAt: localDateTime.nullable().optional(),
  timezone: timeZone.optional(),
  askedBy: askedBy.optional(),
});
const editSendInput = editSendFields
  .refine(({ to, text, sendAt }) => to !== undefined || text !== undefined || sendAt !== undefined)
  .refine(({ sendAt, timezone }) => timezone === undefined || typeof sendAt === 'string');
// The service an attempt went through (the row that confirmed it may be on RCS), and how it was sent.
const attemptService = z.enum(['iMessage', 'SMS', 'RCS']);
const sendMethod = z.enum(['chat', 'participant', 'ui']);
// A claimed request the Mac app is about to send: its method and start time (the Mac's clock, epoch ms), kept while sending.
const markSendingInput = sendRequestInput.extend({ method: sendMethod.optional(), startedAt: time.optional() });
// One attempt the Mac app made, and what it made of the request: sent as its Messages ID, or failed (to retry) or
// unconfirmed (it may have gone out; never retried) for a reason.
const recordAttemptInput = sendRequestInput
  .extend({
    attempt: z.object({
      service: attemptService,
      method: sendMethod,
      at: time,
      result: z.enum(['sent', 'error', 'no_match', 'rejected']),
      error: note.optional(),
    }),
    outcome: z.enum(['sent', 'failed', 'unconfirmed']),
    sentMessageGuid: documentId.optional(),
    reason: note.optional(),
  })
  .refine(({ outcome, sentMessageGuid, reason }) => (outcome === 'sent' ? sentMessageGuid !== undefined : reason !== undefined));
// What the Mac app found in chat.db for a request whose lease ended, and the status it saw (possibly stale): for a
// sending one, the owner's matching row or null; a claimed one's finding is ignored.
const recoverInput = sendRequestInput.extend({
  status: z.enum(['claimed', 'sending']),
  found: z.object({ sentMessageGuid: documentId, service: attemptService, at: time, error: z.boolean() }).nullable(),
});
// A settings change, at least one field. Only JS types are checked here; ranges and rules are settings.ts's.
const settingValue = z.number().optional();
const settingsPatchInput = z
  .strictObject({
    maxAttempts: settingValue,
    imessageAttemptsBeforeSms: settingValue,
    backoffBaseSeconds: settingValue,
    backoffMaxSeconds: settingValue,
    defaultPhoneRegion: z.string().max(16).optional(),
    keepAwakeWhileSending: z.boolean().optional(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined));

// A trusted person: a full name and at least one of phone and email. trusted-people.ts checks the phone in the owner's
// default region (a BAD_REQUEST when invalid). An update or remove names the entry by its id.
const trustedPersonFields = z.object({
  fullName: utf16Max(MAX_NAME_LENGTH).refine((value) => value.trim().length > 0),
  phone: utf16Max(MAX_HANDLE_LENGTH).optional(),
  email: utf16Max(MAX_HANDLE_LENGTH).refine((value) => trustedEmail(value) !== undefined).optional(),
});
const hasContact = ({ phone, email }: { phone?: string; email?: string }) => phone !== undefined || email !== undefined;
const trustedPersonId = z.object({ id: z.uuid() });
const trustedPersonInput = trustedPersonFields.refine(hasContact);
const updateTrustedPersonInput = trustedPersonFields.extend(trustedPersonId.shape).refine(hasContact);
// A connected app, by its record id (the 64-hex SHA-256 of its client_id).
const connectedAppId = z.object({ id: z.string().refine(isClientRecordId) });
// A refused add or update, by its error code.
const TRUSTED_REFUSALS: Record<TrustedPersonRefusal, TRPCError['code']> = { invalid_phone: 'BAD_REQUEST', duplicate: 'CONFLICT', full: 'PRECONDITION_FAILED' };

const t = initTRPC.context<Context>().create({
  // Only the code leaves the bridge: a zod issue or a Firestore error can quote the input (text, handles, GUIDs).
  errorFormatter: ({ shape }) => ({ code: shape.code, message: shape.data.code, data: { code: shape.data.code, httpStatus: shape.data.httpStatus } }),
});

// A procedure only the Mac app may call: any other client is FORBIDDEN, before its input is read.
const macAppProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.macApp) throw new TRPCError({ code: 'FORBIDDEN' });
  return next();
});

export const appRouter = t.router({
  sync: t.router({
    pushMessages: macAppProcedure.input(pushMessagesInput).mutation(async ({ input, ctx }) => {
      const stored = await storeMessages(input);
      const [updates, reactions] = [input.updates?.length ?? 0, input.reactions?.length ?? 0];
      const { updated, reacted, dropped } = stored;
      console.log(`sync pushed: messages=${input.messages.length} chats=${input.chats.length} client=${ctx.clientId} updates=${updates} reactions=${reactions} updated=${updated} reacted=${reacted} dropped=${dropped}`);
      return stored;
    }),
    wipe: macAppProcedure.mutation(async ({ ctx }): Promise<WipeResult> => {
      const { messages, chats, done } = await wipeCloudCopy();
      console.log(`sync wiped: messages=${messages} chats=${chats} client=${ctx.clientId}`);
      return { deleted: messages + chats, done };
    }),
  }),
  // A read names no other collection than chats and messages (and system/settings, for the syncEpoch); an unknown chat or
  // page start is NOT_FOUND.
  read: t.router({
    listChats: t.procedure.input(listChatsInput).query(async ({ input }) => (await listChats(input)) ?? notFound()),
    thread: t.procedure.input(readThreadInput).query(async ({ input }) => (await readThread(input)) ?? notFound()),
    searchMessages: t.procedure.input(searchMessagesInput).query(({ input }) => searchMessages(input)),
    searchChats: t.procedure.input(searchChatsInput).query(({ input }) => searchChats(input)),
    messagesSince: t.procedure.input(messagesSinceInput).query(({ input }) => messagesSince(input)),
  }),
  // A request's transitions run in transactions (outbox-store.ts); one its state does not allow is a CONFLICT, as is a
  // create under a requestId stored with other content. A new create citing a message that is not a trusted person's is
  // FORBIDDEN, and stores nothing; a replay answers the stored request.
  outbox: t.router({
    create: t.procedure.input(createSendInput).mutation(async ({ input, ctx }) => {
      const created = (await createSend(input, ctx.clientId, () => checkedAskedBy(input, 'create', ctx))) ?? conflict();
      if (created === NO_TIMEZONE) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      logSend(created.alreadyExisted ? 'create replayed' : 'created', input.requestId, created.status, ctx);
      return created;
    }),
    status: t.procedure.input(sendRequestInput).query(async ({ input }) => (await sendStatus(input.requestId)) ?? notFound()),
    claim: macAppProcedure.input(sendRequestInput).mutation(async ({ input, ctx }) => {
      const claimed = await claimSend(input.requestId);
      logSend(claimed.claimed ? 'claimed' : `not claimed${claimed.paused ? ' (paused)' : ''}`, input.requestId, claimed.claimed ? 'claimed' : 'unchanged', ctx);
      return claimed;
    }),
    markSending: macAppProcedure.input(markSendingInput).mutation(async ({ input, ctx }) => {
      const status = (await markSending(input)) ?? conflict();
      logSend('marked sending', input.requestId, status, ctx);
      return { status };
    }),
    recordAttempt: macAppProcedure.input(recordAttemptInput).mutation(async ({ input, ctx }) => {
      const status = (await recordAttempt(input)) ?? conflict();
      logSend('attempt recorded', input.requestId, status, ctx);
      return { status };
    }),
    // Any client lists the open requests, and edits or cancels one (the Mac app any, another client only its own); a
    // refusal is an answer, not an error. Another client's change of recipient or text names who asked for it, checked
    // as a create's is: a missing or untrusted askedBy is FORBIDDEN, and nothing is stored.
    listPending: t.procedure.input(listPendingInput).query(({ input, ctx }) => listPendingSends(input, ctx)),
    // A `before` that names no request is NOT_FOUND.
    history: t.procedure.input(sendHistoryInput).query(async ({ input }) => (await sendHistory(input)) ?? notFound()),
    edit: t.procedure.input(editSendInput).mutation(async ({ input, ctx }) => {
      const edited = (await editSend(input, ctx, () => checkedAskedBy(input, 'edit', ctx))) ?? notFound();
      if (edited === NO_TIMEZONE) throw new TRPCError({ code: 'PRECONDITION_FAILED' });
      if (edited.changed) logSend('edited', input.requestId, edited.send.status, ctx);
      else logSend(`edit refused (${edited.reason})`, input.requestId, edited.status, ctx);
      return edited;
    }),
    cancel: t.procedure.input(sendRequestInput).mutation(async ({ input, ctx }) => {
      const cancelled = (await cancelSend(input.requestId, ctx)) ?? notFound();
      logSend(cancelled.changed ? 'cancelled' : `cancel refused (${cancelled.reason})`, input.requestId, cancelled.status, ctx);
      return cancelled;
    }),
    // A recovery declined (a live attempt's lease, a request no longer claimed or sending, or a finding made for another
    // status than the stored one) changes nothing.
    recover: macAppProcedure.input(recoverInput).mutation(async ({ input, ctx }) => {
      const recovered = await recoverSend(input);
      if (recovered.recovered) logSend('recovered', input.requestId, recovered.status, ctx);
      else logSend(`not recovered (${recovered.reason})`, input.requestId, 'unchanged', ctx);
      return recovered;
    }),
  }),
  // The owner's time zone (for a sendAt with no zone of its own), settings, and the global send pause.
  settings: t.router({
    setOwnerTimezone: macAppProcedure.input(z.object({ timezone: timeZone })).mutation(async ({ input, ctx }) => {
      const timezone = await setOwnerTimezone(input.timezone);
      console.log(`settings owner timezone set: client=${ctx.clientId}`);
      return { timezone };
    }),
    // A refused change is an answer, logged by the names of the fields it refused (never a value).
    get: macAppProcedure.query(() => getOwnerSettings()),
    update: macAppProcedure.input(settingsPatchInput).mutation(async ({ input, ctx }) => {
      const answer = await updateOwnerSettings(input);
      const fields = answer.changed ? Object.keys(input) : answer.problems.map(({ field }) => field);
      console.log(`settings ${answer.changed ? 'updated' : 'refused'}: fields=${fields.join(',')} client=${ctx.clientId}`);
      return answer;
    }),
    sendsPaused: t.procedure.query(() => sendPause()),
    setSendsPaused: macAppProcedure.input(z.object({ paused: z.boolean() })).mutation(async ({ input, ctx }) => {
      const view = await setSendPause(input.paused);
      console.log(`settings sends ${input.paused ? 'paused' : 'resumed'}: client=${ctx.clientId}`);
      return view;
    }),
  }),
  // Any client reads the trusted list; only the Mac app changes it. An invalid phone is a BAD_REQUEST, a phone or email on
  // another entry a CONFLICT, an add to a full list a PRECONDITION_FAILED, an unknown id NOT_FOUND.
  trusted: t.router({
    list: t.procedure.query(() => listTrustedPeople()),
    add: macAppProcedure.input(trustedPersonInput).mutation(async ({ input, ctx }) => trustedChange('add', await addTrustedPerson(input), ctx)),
    update: macAppProcedure.input(updateTrustedPersonInput).mutation(async ({ input, ctx }) => trustedChange('update', await updateTrustedPerson(input), ctx, input.id)),
    remove: macAppProcedure.input(trustedPersonId).mutation(async ({ input, ctx }) => {
      const removed = (await removeTrustedPerson(input.id)) ?? notFound();
      logTrusted('removed', input.id, ctx);
      return removed;
    }),
  }),
  // The owner's connected apps, for the Mac app's Connected Apps panel only (connected-apps.ts). A revoke signs the app
  // out everywhere at once; an unknown id is NOT_FOUND. Its log names the revoked client and record, never a name.
  apps: t.router({
    list: macAppProcedure.query(async ({ ctx }): Promise<ConnectedAppsResult> => ({ apps: await connectedApps(db, ctx.clientId) })),
    revoke: macAppProcedure.input(connectedAppId).mutation(async ({ input, ctx }): Promise<RevokedApp> => {
      const revoked = (await revokeConnectedApp(db, input.id)) ?? notFound();
      console.log(`connected app revoked: client=${revoked.clientId ?? '-'} record=${input.id} by=${ctx.clientId}`);
      return { revoked: input.id, isThisCaller: clientRef(db, ctx.clientId).id === input.id };
    }),
  }),
});

/** The procedures' context from a verified access token; macApp only behind /trpc's base-URL bearer check, never MCP's. */
export function contextOf(auth: AuthInfo | undefined, { macApp }: { macApp: boolean }): Context {
  const uid = auth?.extra?.['uid'];
  const clientId = auth?.clientId;
  if (typeof uid !== 'string' || clientId === undefined) throw new Error('verified access token has no uid or client id');
  return { uid, clientId, macApp };
}

function notFound(): never {
  throw new TRPCError({ code: 'NOT_FOUND' });
}

function conflict(): never {
  throw new TRPCError({ code: 'CONFLICT' });
}

// A send request's log line: what happened to it, its status, and the client; never its recipient or text.
function logSend(event: string, requestId: string, status: OutboxStatus | 'unchanged', { clientId }: Context): void {
  console.log(`outbox ${event}: requestId=${requestId} status=${status} client=${clientId}`);
}

// Who asked for a send or its new version, as stored: the owner as given, or a cited message trusted-people.ts finds is
// a trusted person's, with their name; no askedBy or any other citation is FORBIDDEN, logged by requestId only.
async function checkedAskedBy({ requestId, askedBy }: Pick<EditSendInput, 'requestId' | 'askedBy'>, action: 'create' | 'edit', ctx: Context): Promise<AskedBy> {
  if (askedBy?.kind === 'owner') return askedBy;
  if (askedBy !== undefined) {
    const fullName = await trustedAuthorOf(askedBy.messageGuid);
    if (fullName !== undefined) return { ...askedBy, fullName };
  }
  logSend(`${action} refused (${askedBy ? 'untrusted_basis' : 'no_basis'})`, requestId, 'unchanged', ctx);
  throw new TRPCError({ code: 'FORBIDDEN' });
}

// A trusted add's or update's answer, logged: the person as stored, or its refusal (or an unknown id) as an error.
function trustedChange(change: 'add' | 'update', answer: TrustedPersonAnswer | TrustedPersonRefusal | undefined, ctx: Context, id?: string): TrustedPersonAnswer {
  if (answer === undefined) return notFound();
  if (typeof answer === 'string') {
    logTrusted(`${change} refused (${answer})`, id, ctx);
    throw new TRPCError({ code: TRUSTED_REFUSALS[answer] });
  }
  logTrusted(change === 'add' ? 'added' : 'updated', answer.person.id, ctx);
  return answer;
}

// A trusted list change's log line: what happened, the entry's id (none for a refused add) and the client; never a name,
// phone number or email.
function logTrusted(event: string, id: string | undefined, { clientId }: Context): void {
  console.log(`trusted ${event}: id=${id ?? 'none'} client=${clientId}`);
}

export type AppRouter = typeof appRouter;
