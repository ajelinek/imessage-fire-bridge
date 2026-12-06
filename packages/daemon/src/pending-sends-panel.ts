// The tray popover's Pending Sends panel, main side (F017): the owner reviews, edits and cancels the open send requests.
// Its snapshot is the bridge's own list (outbox.listPending), kept by bridge-list-feed.ts (shared with the Send History
// and Settings panels): refetched when the popover opens, on every change to the open requests while linked, on becoming
// linked, and on the page's Try Again. The page's edit and cancel are checked here (their shape: a requestId, and an
// edit's text, recipient and time as strings, the time null to send now), never trusted, sent to the bridge with only the
// fields given, and answered with "Saved" or "Cancelled", or why not: the bridge's own refusal message, or a fixed one.
// Every answer refetches the list. F019: a loaded snapshot also says whether every send is paused (the core's send
// pause), and every change of that refetches it. Nothing here logs, so no recipient or text reaches a log.
import type { CancelAnswer, EditAnswer, PendingSends } from '../../function/src/pending-sends.js';
import type { EditSendInput } from '../../function/src/router.js';
import type { BridgeApp } from './app.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const PENDING_SENDS_CHANNELS = {
  snapshot: 'pending-sends:snapshot',
  edit: 'pending-sends:edit',
  cancel: 'pending-sends:cancel',
  refresh: 'pending-sends:refresh',
} as const;
/**
 * What the panel shows: not linked, the first list loading, a list that couldn't be fetched, or the bridge's list, with
 * whether every send is paused (F019).
 */
export type PendingSendsSnapshot = BridgeListSnapshot<PendingSends & { paused: boolean }>;
/** The answer to an edit or cancel: whether it changed the request, and the line the page shows. */
export type IntentAnswer = { ok: boolean; message: string };
/** The core the panel reads its status from and makes its bridge calls through, and (F019) its send pause. */
export type PendingSendsCore = BridgeListCore & Pick<BridgeApp, 'sendPause'>;

const SAVED: IntentAnswer = { ok: true, message: 'Saved' };
const CANCELLED: IntentAnswer = { ok: true, message: 'Cancelled' };
const CHECK_INPUT = 'Check the recipient, message and time, then try again.';
const NOT_SENT: IntentAnswer = { ok: false, message: CHECK_INPUT };
// The page's line for a call the bridge refused, by its HTTP status.
const REFUSALS: Readonly<Record<number, string>> = {
  400: CHECK_INPUT,
  404: 'This send is no longer on the bridge.',
  412: 'The bridge doesn’t know this Mac’s time zone yet. Try again in a moment.',
};
// An edit's fields the page may send, each with the values it may take.
const EDIT_FIELDS: Readonly<Record<'to' | 'text' | 'sendAt', (value: unknown) => boolean>> = {
  to: isString,
  text: isString,
  sendAt: (value) => value === null || isString(value),
};

/** The Pending Sends panel on this core, for the popover's controller (popover-window.ts). */
export function pendingSendsPanel(core: PendingSendsCore): PopoverPanel {
  // Each list is shown with the pause as the core holds it then (F019), and every change of the pause refetches it.
  const fetchList = async (options: BridgeCallOptions) => ({ ...(await bridgeTrpc(options).outbox.listPending.query({})), paused: core.sendPause.paused === true });
  const feed = new BridgeListFeed(core, fetchList, LOAD_FAILED);
  core.sendPause.onChange(() => feed.refresh());
  // An edit or cancel through the feed: this answer when it changed the request, else why not; then a refetch.
  const change = (call: (options: BridgeCallOptions) => Promise<EditAnswer | CancelAnswer>, done: IntentAnswer) =>
    feed.change({ call, answer: (answer) => (answer.changed ? done : { ok: false, message: answer.message }), failed: (message): IntentAnswer => ({ ok: false, message }), refusals: REFUSALS });
  return feed.panel(PENDING_SENDS_CHANNELS, {
    [PENDING_SENDS_CHANNELS.edit]: (input) => {
      const edit = editInput(input);
      return edit === undefined ? NOT_SENT : change((options) => bridgeTrpc(options).outbox.edit.mutate(edit), SAVED);
    },
    [PENDING_SENDS_CHANNELS.cancel]: (input) => {
      if (!isRecord(input) || !isString(input['requestId'])) return NOT_SENT;
      const requestId = input['requestId'];
      return change((options) => bridgeTrpc(options).outbox.cancel.mutate({ requestId }), CANCELLED);
    },
  });
}

// The page's edit as the bridge takes it, with only the fields given; undefined when its shape is not an edit's.
function editInput(input: unknown): EditSendInput | undefined {
  if (!isRecord(input) || !isString(input['requestId'])) return undefined;
  const fields = Object.entries(EDIT_FIELDS).filter(([field]) => input[field] !== undefined);
  if (!fields.every(([field, valid]) => valid(input[field]))) return undefined;
  return { requestId: input['requestId'], ...Object.fromEntries(fields.map(([field]) => [field, input[field]])) } as EditSendInput;
}
