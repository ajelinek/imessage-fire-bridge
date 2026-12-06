// The app's calls to the bridge's tRPC router (/trpc, F005; F012's outbox calls), made as callBridge makes the REST
// calls (F015 adds recover; F016 setOwnerTimezone; F017 the pending sends' list, edit and cancel, for the tray popover;
// F021 the send history, for its panel; F025 the owner's settings, read and changed, for its Settings panel; F019 the send
// pause's read and set):
// with the app's access token and API version, through the app's fetch. A refusal rejects as callBridge's do
// (ApiVersionMismatchError for another API version, BridgeRefusalError otherwise), so BridgeApp.withRenewedSession renews
// a 401 unchanged. The router and outbox store are imported for their types only, so none of the bridge's code reaches
// the app. F018 adds the trusted people's list, add, update and remove, for the popover's Trusted People panel. F027 adds
// what the health check calls: a send's create and status, the messages stored since a cursor, and a message search.
// The connected apps' list and revoke serve the popover's Connected Apps panel.
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import { API_VERSION, API_VERSION_HEADER } from '../../function/src/api-contract.js';
import type { MessageHit, MessagesSincePage } from '../../function/src/message-reads.js';
import type { Claimed, Created, Recovered, SendStatus } from '../../function/src/outbox-store.js';
import type { CancelAnswer, EditAnswer, PendingSends } from '../../function/src/pending-sends.js';
import type { SendHistory } from '../../function/src/send-history.js';
import type { OwnerSettings, SettingsAnswer } from '../../function/src/settings.js';
import type {
  AppRouter,
  ConnectedAppsResult,
  EditSendInput,
  MarkSendingInput,
  PushMessagesInput,
  PushMessagesResult,
  RecordAttemptInput,
  RecoverInput,
  RevokedApp,
  SettingsPatchInput,
  TrustedPersonInput,
  UpdateTrustedPersonInput,
  WipeResult,
} from '../../function/src/router.js';
import type { SendPauseView } from '../../function/src/send-pause.js';
import type { TrustedPeople, TrustedPersonAnswer, TrustedPersonRemoved } from '../../function/src/trusted-people.js';
import { bridgeRefusal, isRefusal, type BridgeCallOptions } from './link.js';

const TRPC_PATH = '/trpc';

/**
 * sync.pushMessages: stores these messages and their chats, and these updates and reactions (F006), in the bridge's
 * cloud copy; resolves with its counts: messages new, messages updated, messages reacted to, and items dropped. The
 * signal cancels the call (its fetch included), and once aborted no call is made, so a call abandoned during a session
 * renewal is not made again.
 */
export function pushMessages(options: BridgeCallOptions, input: PushMessagesInput, signal?: AbortSignal): Promise<PushMessagesResult> {
  return mutation(signal, () => bridgeClient(options).sync.pushMessages.mutate(input, { signal }));
}

/**
 * sync.wipe (F007): deletes up to 400 documents of the bridge's cloud copy, messages first, then chats; resolves with
 * how many it deleted and whether the copy is empty now. Cancelled by the signal as pushMessages is.
 */
export function wipeCloudCopy(options: BridgeCallOptions, signal?: AbortSignal): Promise<WipeResult> {
  return mutation(signal, () => bridgeClient(options).sync.wipe.mutate(undefined, { signal }));
}

/**
 * outbox.claim (F012): claims this queued send request for the app to send; resolves with its recipient, text and text
 * hash, or claimed false when the bridge has it in any other state. Cancelled by the signal as pushMessages is.
 */
export function claimSend(options: BridgeCallOptions, requestId: string, signal?: AbortSignal): Promise<Claimed> {
  return mutation(signal, () => bridgeClient(options).outbox.claim.mutate({ requestId }, { signal }));
}

/**
 * outbox.markSending (F012): marks the claimed request sending, by this method, started at this time by the app's clock
 * (F015); a request not claimed is refused (CONFLICT).
 */
export function markSending(options: BridgeCallOptions, input: MarkSendingInput): Promise<{ status: string }> {
  return mutation(undefined, () => bridgeClient(options).outbox.markSending.mutate(input));
}

/** outbox.recordAttempt (F012): records the sending request's attempt and outcome; resolves with its new status. */
export function recordAttempt(options: BridgeCallOptions, input: RecordAttemptInput): Promise<{ status: string }> {
  return mutation(undefined, () => bridgeClient(options).outbox.recordAttempt.mutate(input));
}

/**
 * outbox.recover (F015): recovers the claimed or sending request whose lease has ended by what the app found in chat.db;
 * resolves with its new status, or why the bridge left it as it is.
 */
export function recoverSend(options: BridgeCallOptions, input: RecoverInput): Promise<Recovered> {
  return mutation(undefined, () => bridgeClient(options).outbox.recover.mutate(input));
}

/**
 * settings.setOwnerTimezone (F016): makes this IANA zone the owner's on the bridge, which a scheduled send naming no zone
 * is read in; resolves with its canonical name. Cancelled by the signal as pushMessages is.
 */
export function setOwnerTimezone(options: BridgeCallOptions, timezone: string, signal?: AbortSignal): Promise<{ timezone: string }> {
  return mutation(signal, () => bridgeClient(options).settings.setOwnerTimezone.mutate({ timezone }, { signal }));
}

/** settings.sendsPaused (F019): whether every send is paused, and since when. Cancelled by the signal as pushMessages is. */
export function sendPauseStatus(options: BridgeCallOptions, signal?: AbortSignal): Promise<SendPauseView> {
  return mutation(signal, () => bridgeClient(options).settings.sendsPaused.query(undefined, { signal }));
}

/** settings.setSendsPaused (F019): pauses or resumes every send; resolves with the pause as the bridge then holds it. */
export function setSendsPaused(options: BridgeCallOptions, paused: boolean): Promise<SendPauseView> {
  return mutation(undefined, () => bridgeClient(options).settings.setSendsPaused.mutate({ paused }));
}

/** outbox.listPending (F017): the open send requests, oldest due first, with their text; at most `limit` (the bridge's default when omitted). */
export function listPendingSends(options: BridgeCallOptions, limit?: number): Promise<PendingSends> {
  return mutation(undefined, () => bridgeClient(options).outbox.listPending.query(limit === undefined ? {} : { limit }));
}

/**
 * outbox.history (F021): the send history, newest first, with each request's attempts, text and requesting app; at most
 * `limit` (the bridge's default when omitted), after the request `before`.
 */
export function listSendHistory(options: BridgeCallOptions, input: { limit?: number; before?: string } = {}): Promise<SendHistory> {
  return mutation(undefined, () => bridgeClient(options).outbox.history.query(input));
}

/**
 * outbox.edit (F017): changes a scheduled or queued request's recipient, text or time, as given; resolves with the
 * request as the list shows it, or the bridge's refusal (changed false, a reason and its message).
 */
export function editSend(options: BridgeCallOptions, input: EditSendInput): Promise<EditAnswer> {
  return mutation(undefined, () => bridgeClient(options).outbox.edit.mutate(input));
}

/** outbox.cancel (F017): cancels a scheduled, queued or retry_wait request; resolves with cancelled, or the bridge's refusal. */
export function cancelSend(options: BridgeCallOptions, requestId: string): Promise<CancelAnswer> {
  return mutation(undefined, () => bridgeClient(options).outbox.cancel.mutate({ requestId }));
}

/**
 * outbox.create (F027's test send): queues this text to this recipient under this requestId, as the owner's own send
 * (askedBy owner: the owner asks for it in the Mac app); resolves with its status.
 */
export function createSend(options: BridgeCallOptions, input: { requestId: string; to: string; text: string }): Promise<Created> {
  return mutation(undefined, () => bridgeClient(options).outbox.create.mutate({ ...input, askedBy: { kind: 'owner' } }));
}

/** outbox.status (F027): where the request is (never its text); a requestId the bridge does not hold is refused (NOT_FOUND). */
export function sendStatus(options: BridgeCallOptions, requestId: string): Promise<SendStatus> {
  return mutation(undefined, () => bridgeClient(options).outbox.status.query({ requestId }));
}

/**
 * read.messagesSince (F027): the messages stored after this cursor, a page at a time, and the cursor to pass next; with no
 * cursor, a starting cursor and no messages; stale when the cursor is from before a rebuild.
 */
export function messagesSince(options: BridgeCallOptions, input: { cursor?: string | undefined; limit?: number }): Promise<MessagesSincePage> {
  return mutation(undefined, () => bridgeClient(options).read.messagesSince.query(input));
}

/** read.searchMessages (F027): the stored messages with the query's words, newest first, sent at or after `after` when given. */
export function searchMessages(options: BridgeCallOptions, input: { query: string; after?: string; limit?: number }): Promise<{ messages: MessageHit[] }> {
  return mutation(undefined, () => bridgeClient(options).read.searchMessages.query(input));
}

/** settings.get (F025): the owner's settings, as the bridge holds them (its defaults for any it does not store). */
export function getSettings(options: BridgeCallOptions): Promise<OwnerSettings> {
  return mutation(undefined, () => bridgeClient(options).settings.get.query());
}

/**
 * settings.update (F025): changes the settings the patch names; resolves with the settings now, or the bridge's refusal
 * (changed false, every problem, nothing stored).
 */
export function updateSettings(options: BridgeCallOptions, patch: SettingsPatchInput): Promise<SettingsAnswer> {
  return mutation(undefined, () => bridgeClient(options).settings.update.mutate(patch));
}

/** trusted.list (F018): the owner's trusted people, sorted by full name. */
export function listTrustedPeople(options: BridgeCallOptions): Promise<TrustedPeople> {
  return mutation(undefined, () => bridgeClient(options).trusted.list.query());
}

/** trusted.add (F018): adds a trusted person; resolves with the entry as stored, or rejects with the bridge's refusal. */
export function addTrustedPerson(options: BridgeCallOptions, input: TrustedPersonInput): Promise<TrustedPersonAnswer> {
  return mutation(undefined, () => bridgeClient(options).trusted.add.mutate(input));
}

/** trusted.update (F018): replaces a trusted person's name, phone number and email; resolves with the entry as stored. */
export function updateTrustedPerson(options: BridgeCallOptions, input: UpdateTrustedPersonInput): Promise<TrustedPersonAnswer> {
  return mutation(undefined, () => bridgeClient(options).trusted.update.mutate(input));
}

/** trusted.remove (F018): removes a trusted person. */
export function removeTrustedPerson(options: BridgeCallOptions, id: string): Promise<TrustedPersonRemoved> {
  return mutation(undefined, () => bridgeClient(options).trusted.remove.mutate({ id }));
}

/** apps.list: the owner's connected apps, this Mac marked isThisCaller. */
export function listConnectedApps(options: BridgeCallOptions): Promise<ConnectedAppsResult> {
  return mutation(undefined, () => bridgeClient(options).apps.list.query());
}

/** apps.revoke: signs the connected app with this record id out everywhere; the answer says whether it was this Mac. */
export function revokeConnectedApp(options: BridgeCallOptions, id: string): Promise<RevokedApp> {
  return mutation(undefined, () => bridgeClient(options).apps.revoke.mutate({ id }));
}

// Makes the call (a query too) unless the signal is aborted already; a refusal rejects as itself.
async function mutation<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  try {
    signal?.throwIfAborted();
    return await call();
  } catch (error) {
    // The client wraps the refusal its fetch threw; the app's callers expect the refusal itself.
    const cause = error instanceof TRPCClientError ? (error.cause as unknown) : undefined;
    throw isRefusal(cause) ? cause : error;
  }
}

function bridgeClient({ bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: BridgeCallOptions) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: new URL(TRPC_PATH, bridge.baseUrl).href,
        headers: { authorization: `Bearer ${accessToken}`, [API_VERSION_HEADER]: String(apiVersion) },
        fetch: async (url, init) => {
          const response = await bridgeFetch(String(url), init as RequestInit | undefined);
          if (!response.ok) throw await bridgeRefusal(response, apiVersion, TRPC_PATH);
          return response;
        },
      }),
    ],
  });
}
