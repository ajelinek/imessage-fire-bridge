// The bridge's one tRPC router (D04), mounted at /trpc behind the Mac app's bearer check and the API-version check
// (index.ts). Procedures get the verified token's { uid, clientId } as context and take zod-checked input. Error
// answers never echo input: the formatter keeps only the error's code. F005 adds sync.pushMessages: the Mac's new
// chat.db rows, already decoded and named on the Mac (the bridge recomputes nothing), stored in one batched write; F006
// adds updates to messages already stored (an edit's text, isOtp and editedAt; an unsend's text, isOtp and retractedAt;
// a delivered or read receipt's deliveredAt or readAt) and tapbacks' reactions on them, merged into them in the same
// write (message-store.ts). F007 adds sync.wipe for a rebuild: each call deletes up to 400 documents of the cloud copy,
// messages first, then chats (message-store.ts), and takes no input, so no caller can name another collection. F008 adds
// a message's attachments: each one's Messages attachment ID, name, MIME type and the caption the Mac made for it (the
// bridge composes the stored text from the body and the captions, message-store.ts, and never captions); no field
// carries a file's path, its contents or a captioning command. F009 adds the read namespace: the owner's chats, most
// recent first (all, or a person's), and a chat's thread, page by page from the cloud copy (message-reads.ts), one-time
// codes left out. Its procedures are what the MCP read tools call (mcp.ts). F010 adds the search procedures to it: the
// messages with a query's words (by chat, sender or sent time), newest first, and the chats by name (message-search.ts).
// F011 adds read.messagesSince: the messages stored after an opaque cursor, in chat.db ROWID order, a page at a time,
// one-time codes left out; a cursor from before a rebuild (sync.wipe increments syncEpoch) is stale (message-reads.ts).
// F012 adds the outbox namespace (outbox-store.ts): any signed-in client queues a text (create) and reads a request's
// status; only the Mac app claims a request, marks it sending and records its attempt, as only it syncs (macAppOnly).
// Its logs carry the requestId, status and client, never the recipient or text. F013 retries a failed attempt: its record
// puts the request in retry_wait (or failed, its attempts exhausted), and a later claim answers which service the next
// attempt sends through; an attempt may be recorded as RCS, the service of the row that confirmed it. F014: a claim also
// answers the previous attempt's method, and a ui attempt (a new conversation) fails for its own reasons (screen_locked,
// accessibility_denied), short codes like any other. F015: markSending takes the attempt's method and the Mac app's
// start time, and the Mac app recovers a claimed or sending request whose lease has ended (recover) with the row it found
// in chat.db, if any. F016: create takes an optional sendAt (a local date-time with no offset) and timezone (an IANA zone,
// only with a sendAt); a sendAt with no zone and none known for the owner is a PRECONDITION_FAILED. The settings
// namespace's setOwnerTimezone, the Mac app's only, keeps the owner's zone in step with the Mac's. F017: any signed-in
// client (agents and the Mac app's popover) lists the open requests with their text (listPending), edits a scheduled or
// queued one's text, recipient or time (edit), and cancels a scheduled, queued or retry_wait one (cancel), through
// pending-sends.ts; a change its status does not allow is a normal answer (changed: false, with a reason), logged by its
// reason only. F021: any signed-in client reads the send history (history): every request, newest first, with its
// attempts, its text and the app that requested it (send-history.ts), a page at a time; a read, so it logs nothing.
// F025: the settings namespace's get and update, the Mac app's only (no MCP tool), read and change the owner's settings
// (settings.ts); a value its rules refuse is a normal answer naming each problem, logged by field name. F018 adds the
// trusted namespace (trusted-people.ts): any signed-in client lists the owner's trusted people;
// only the Mac app adds, updates and removes one (macAppProcedure), so no agent ever writes the list, whatever its tools.
// Its logs carry the entry's id and the client, never a name, phone number or email. F019: any signed-in client reads
// whether every send is paused (settings.sendsPaused); only the Mac app pauses or resumes (settings.setSendsPaused,
// send-pause.ts), and while paused a claim takes nothing and answers paused.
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
// Firestore document ids, as api-contract.ts's isDocumentId takes them (within the limit in UTF-8 bytes, never a path
// separator).
const documentId = z.string().refine(isDocumentId);
const handle = utf16Max(MAX_HANDLE_LENGTH).refine((value) => value.length > 0);
const name = utf16Max(MAX_NAME_LENGTH).nullable();
const service = z.enum(['iMessage', 'SMS', 'MMS', 'RCS']);
// Times are epoch milliseconds; null when chat.db has none.
const time = z.number().int().nonnegative();
const epochMs = time.nullable();
const text = utf16Max(MAX_TEXT_LENGTH).nullable();
// An attachment of a message (F008): its Messages attachment ID, name and MIME type (null when chat.db has none), and its
// caption, only when the Mac made one.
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
  // The Messages ID of the message an inline reply answers (F006); set once, at insert, and never updated.
  replyToGuid: documentId.nullable().optional(),
  error: z.number().int(),
  // The message's attachments (F008), only when it has any; its text stays the body, within MAX_TEXT_LENGTH.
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
// A stored message's current state, as the Mac read it after the message changed (F006): at least one of its fields
// (an unsend carries no editedAt, and nothing clears a stored editedAt, retractedAt, deliveredAt or readAt).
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
// A tapback on a stored message (F006): who sent it ("me" for the owner, else their handle), its type, its emoji (only,
// and always, for the emoji type), when it was sent, and removed when it takes back its sender's tapback of that type
// (and emoji).
const reaction = z
  .object({
    messageGuid: documentId,
    from: handle,
    type: z.enum(['love', 'like', 'dislike', 'laugh', 'emphasize', 'question', 'emoji']),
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

// A page of the read namespace (F009): at most this many chats or messages, this many unless the call asks for fewer.
const MAX_CHATS_PER_PAGE = 50;
const CHATS_PER_PAGE = 20;
const MAX_MESSAGES_PER_PAGE = 100;
const MESSAGES_PER_PAGE = 50;
const pageSize = (max: number, size: number) => z.number().int().min(1).max(max).default(size);
// The chats, most recent first: only those a person (a phone number or email, in any common form) is in, when one is
// named; the page after the chat `before` (the previous page's nextBefore).
export const listChatsInput = z.object({ person: handle.optional(), limit: pageSize(MAX_CHATS_PER_PAGE, CHATS_PER_PAGE), before: documentId.optional() });
// A chat's thread, newest page first: the page before the message `before` (the previous page's nextBefore).
export const readThreadInput = z.object({ chatGuid: documentId, limit: pageSize(MAX_MESSAGES_PER_PAGE, MESSAGES_PER_PAGE), before: documentId.optional() });
// The messages stored since a cursor (F011): the page after `cursor` (a previous call's), or a starting cursor without one.
export const messagesSinceInput = z.object({ cursor: z.string().regex(CURSOR_PATTERN).optional(), limit: pageSize(MAX_MESSAGES_PER_PAGE, MESSAGES_PER_PAGE) });

// A search (F010): a query with a word in it, within a length; at most this many hits per call, this many unless the
// call asks for fewer.
const MAX_MESSAGE_QUERY_LENGTH = 500;
const MAX_CHAT_QUERY_LENGTH = 200;
const MAX_MESSAGE_HITS = 50;
const MESSAGE_HITS = 20;
const MAX_CHAT_HITS = 20;
const CHAT_HITS = 10;
const searchQuery = (max: number) => utf16Max(max).refine((query) => query.trim().length > 0);
const sentTime = z.iso.datetime({ offset: true });
// The messages with the query's words, newest first: only a chat's, a sender's (a phone number or email, in any common
// form), or those sent at or after `after` and before `before`, when asked.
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

// A send (F012): its requestId (the caller's UUID, so a retry never sends twice), a recipient of at most this many
// characters (a handle or a chat's GUID, normalized by outbox-store.ts) and a text with a word in it; an attempt's error
// and a failure's reason are short, non-sensitive codes or notes.
const MAX_RECIPIENT_LENGTH = 1_000;
const MAX_REASON_LENGTH = 200;
export const sendRequestInput = z.object({ requestId: z.uuid() });
const note = utf16Max(MAX_REASON_LENGTH).refine((value) => value.length > 0);
// F016: when to send, as a local date-time with no offset naming a real date and time, and an IANA zone (at most this
// many characters) to read it in.
const MAX_TIMEZONE_LENGTH = 100;
const timeZone = utf16Max(MAX_TIMEZONE_LENGTH).refine(isTimeZone);
// A send's recipient, text and time, as a create takes them and (F017) an edit changes them.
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
// F017: the open requests, oldest due first: at most this many, this many unless the call asks for fewer.
const MAX_PENDING_PER_PAGE = 100;
const PENDING_PER_PAGE = 50;
export const listPendingInput = z.object({ limit: pageSize(MAX_PENDING_PER_PAGE, PENDING_PER_PAGE) });
// F021: the send history, newest first: at most this many, this many unless the call asks for fewer; the page after the
// request `before` (the previous page's last requestId).
const MAX_HISTORY_PER_PAGE = 100;
const HISTORY_PER_PAGE = 50;
export const sendHistoryInput = z.object({ limit: pageSize(MAX_HISTORY_PER_PAGE, HISTORY_PER_PAGE), before: sendRequestInput.shape.requestId.optional() });
// An edit's fields (F017): a new recipient, text or time, each only when changed; a sendAt of null sends it now. The MCP
// tool takes them as they are, and the procedure refines them: at least one change, and a zone only with a local sendAt.
export const editSendFields = sendRequestInput.extend({ to: recipient.optional(), text: sendText.optional(), sendAt: localDateTime.nullable().optional(), timezone: timeZone.optional() });
const editSendInput = editSendFields
  .refine(({ to, text, sendAt }) => to !== undefined || text !== undefined || sendAt !== undefined)
  .refine(({ sendAt, timezone }) => timezone === undefined || typeof sendAt === 'string');
// The service an attempt went through (the row that confirmed it may be on RCS), and how it was sent.
const attemptService = z.enum(['iMessage', 'SMS', 'RCS']);
const sendMethod = z.enum(['chat', 'participant', 'ui']);
// A claimed request the Mac app is about to send (F015: by this method, from this time by its own clock, epoch ms, both
// kept while it is sending).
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
// What the Mac app found in chat.db for a request whose lease ended (F015), and the status it found it for (its view of
// the request, which may be out of date): for a sending one, the owner's row with its text, by its Messages ID, service,
// sent time and whether it has a send error, or null for none; a claimed one's is ignored.
const recoverInput = sendRequestInput.extend({
  status: z.enum(['claimed', 'sending']),
  found: z.object({ sentMessageGuid: documentId, service: attemptService, at: time, error: z.boolean() }).nullable(),
});
// F025: a change of the owner's settings, at least one of them; only their JS types are checked here (a wrong type
// is only a broken client's), their ranges and rules are settings.ts's.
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

// A trusted person (F018): a full name with a word in it, and a phone number and an email, each optional (at least one);
// the email as normalizeRecipient takes one. The phone number is checked by trusted-people.ts, in the owner's default
// phone region (F025), refused there as a BAD_REQUEST. An update or remove names the entry by its id.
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
      const created = (await createSend(input, ctx.clientId, () => checkedAskedBy(input, ctx))) ?? conflict();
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
    // F017: any client lists the open requests, and edits or cancels one (the Mac app any, another client only its
    // own); a refusal is an answer, not an error.
    listPending: t.procedure.input(listPendingInput).query(({ input, ctx }) => listPendingSends(input, ctx)),
    // F021: any client reads the send history; a `before` that names no request is NOT_FOUND.
    history: t.procedure.input(sendHistoryInput).query(async ({ input }) => (await sendHistory(input)) ?? notFound()),
    edit: t.procedure.input(editSendInput).mutation(async ({ input, ctx }) => {
      const edited = (await editSend(input, ctx)) ?? notFound();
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
  // F016: the owner's time zone, which a sendAt with no zone of its own is read in. F025: the owner's settings. F019:
  // whether every send is paused.
  settings: t.router({
    setOwnerTimezone: macAppProcedure.input(z.object({ timezone: timeZone })).mutation(async ({ input, ctx }) => {
      const timezone = await setOwnerTimezone(input.timezone);
      console.log(`settings owner timezone set: client=${ctx.clientId}`);
      return { timezone };
    }),
    // F025: the owner's settings; a refused change is an answer, logged by the names of the fields it refused (never a
    // value).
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
  // F018: the owner's trusted people. Any client reads the list; only the Mac app changes it. A phone number that is none
  // in the owner's default region is a BAD_REQUEST, a phone number or email on another entry a CONFLICT, an add to a full
  // list a PRECONDITION_FAILED, an unknown id NOT_FOUND.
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

/**
 * The procedures' context from a verified access token (the bearer check or the MCP endpoint's ran first), and whether
 * its check admits only the Mac app (/trpc's base-URL bearer check does, F009; the MCP endpoint's does not).
 */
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

// Who asked for a send, as stored: the owner as given, or a cited message trusted-people.ts finds is a trusted person's,
// with their name; any other citation is FORBIDDEN, logged by requestId only (never the message, sender or name).
async function checkedAskedBy({ requestId, askedBy }: CreateSendInput, ctx: Context): Promise<AskedBy> {
  if (askedBy.kind === 'owner') return askedBy;
  const fullName = await trustedAuthorOf(askedBy.messageGuid);
  if (fullName !== undefined) return { ...askedBy, fullName };
  logSend('create refused (untrusted_basis)', requestId, 'unchanged', ctx);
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
