// The tray popover's Pending Sends panel, main side: the owner reviews, edits and cancels open send requests. The page's
// edit and cancel are shape-checked here, never trusted, and sent with only the fields given. The snapshot also carries
// the send pause. Nothing here logs, so no recipient or text reaches a log.
import type { CancelAnswer, EditAnswer, PendingSends } from '../../function/src/pending-sends.js';
import type { EditSendInput } from '../../function/src/router.js';
import type { BridgeApp } from './app.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** Named again in popover-preload.cts's PANELS table. */
export const PENDING_SENDS_CHANNELS = {
  snapshot: 'pending-sends:snapshot',
  edit: 'pending-sends:edit',
  cancel: 'pending-sends:cancel',
  refresh: 'pending-sends:refresh',
} as const;
export type PendingSendsSnapshot = BridgeListSnapshot<PendingSends & { paused: boolean }>;
/** message is the line the page shows. */
export type IntentAnswer = { ok: boolean; message: string };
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
// The edit fields the page may send; a null sendAt means send now.
const EDIT_FIELDS: Readonly<Record<'to' | 'text' | 'sendAt', (value: unknown) => boolean>> = {
  to: isString,
  text: isString,
  sendAt: (value) => value === null || isString(value),
};

export function pendingSendsPanel(core: PendingSendsCore): PopoverPanel {
  // Each list carries the pause as the core holds it then, and every change of the pause refetches it.
  const fetchList = async (options: BridgeCallOptions) => ({ ...(await bridgeTrpc(options).outbox.listPending.query({})), paused: core.sendPause.paused === true });
  const feed = new BridgeListFeed(core, fetchList, LOAD_FAILED);
  core.sendPause.onChange(() => feed.refresh());
  // Answers done only when the bridge changed the request, else its reason; the feed refetches either way.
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

// Keeps only the fields given; undefined when the shape is not an edit's.
function editInput(input: unknown): EditSendInput | undefined {
  if (!isRecord(input) || !isString(input['requestId'])) return undefined;
  const fields = Object.entries(EDIT_FIELDS).filter(([field]) => input[field] !== undefined);
  if (!fields.every(([field, valid]) => valid(input[field]))) return undefined;
  return { requestId: input['requestId'], ...Object.fromEntries(fields.map(([field]) => [field, input[field]])) } as EditSendInput;
}
