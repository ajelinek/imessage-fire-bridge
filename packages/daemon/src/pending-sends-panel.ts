// The tray popover's Pending Sends panel, main side (F017): the owner reviews, edits and cancels the open send requests.
// Its snapshot is the bridge's own list (outbox.listPending, through the core's bridge calls): the one owner of the list
// is the bridge, and the panel only refetches it when the popover opens, on every change to the open requests while
// linked, on becoming linked, and on the page's Try Again; at most one fetch runs, with one more after it when asked
// meanwhile (panel-support.ts's BridgeView, which F025's Settings panel shares). Outside Linked the snapshot says so. The
// page's edit and cancel are checked here (their shape: a requestId, and an edit's text, recipient and time as strings,
// the time null to send now), never trusted, sent to the bridge with only the fields given, and answered with "Saved" or
// "Cancelled", or why not: the bridge's own refusal message, or a fixed one. Every answer refetches the list. Nothing here
// logs, so no recipient or text reaches a log.
import type { CancelAnswer, EditAnswer, PendingSend, PendingSends } from '../../function/src/pending-sends.js';
import type { EditSendInput } from '../../function/src/router.js';
import type { BridgeApp } from './app.js';
import type { BridgeCallOptions } from './link.js';
import { BridgeView, isRecord, isString, type UnloadedSnapshot } from './panel-support.js';
import type { PopoverPanel } from './popover-window.js';
import { cancelSend, editSend, listPendingSends } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const PENDING_SENDS_CHANNELS = {
  snapshot: 'pending-sends:snapshot',
  edit: 'pending-sends:edit',
  cancel: 'pending-sends:cancel',
  refresh: 'pending-sends:refresh',
} as const;
/** What the panel shows: not linked, the first list loading, a list that couldn't be fetched, or the bridge's list. */
export type PendingSendsSnapshot = UnloadedSnapshot | { state: 'loaded'; sends: PendingSend[]; hasMore: boolean };
/** The answer to an edit or cancel: whether it changed the request, and the line the page shows. */
export type IntentAnswer = { ok: boolean; message: string };
/** The core the panel reads its status from and makes its bridge calls through. */
export type PendingSendsCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus' | 'onOutboxChange'>;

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
  const view = new BridgeView(core, {
    fetch: (options: BridgeCallOptions) => listPendingSends(options),
    loaded: ({ sends, hasMore }: PendingSends): PendingSendsSnapshot => ({ state: 'loaded', sends, hasMore }),
  });
  const change = (call: (options: BridgeCallOptions) => Promise<EditAnswer | CancelAnswer>, done: IntentAnswer) =>
    view.change({ call, answer: (answer) => (answer.changed ? done : { ok: false, message: answer.message }), failed: (message): IntentAnswer => ({ ok: false, message }), refusals: REFUSALS });
  return {
    snapshotChannel: PENDING_SENDS_CHANNELS.snapshot,
    intents: {
      [PENDING_SENDS_CHANNELS.edit]: (input) => {
        const edit = editInput(input);
        return edit === undefined ? NOT_SENT : change((options) => editSend(options, edit), SAVED);
      },
      [PENDING_SENDS_CHANNELS.cancel]: (input) => {
        if (!isRecord(input) || !isString(input['requestId'])) return NOT_SENT;
        const requestId = input['requestId'];
        return change((options) => cancelSend(options, requestId), CANCELLED);
      },
      [PENDING_SENDS_CHANNELS.refresh]: () => view.refresh(),
    },
    start: (publish) => {
      view.start(publish);
      core.onOutboxChange(() => view.refresh());
    },
    opened: () => view.refresh(),
  };
}

// The page's edit as the bridge takes it, with only the fields given; undefined when its shape is not an edit's.
function editInput(input: unknown): EditSendInput | undefined {
  if (!isRecord(input) || !isString(input['requestId'])) return undefined;
  const fields = Object.entries(EDIT_FIELDS).filter(([field]) => input[field] !== undefined);
  if (!fields.every(([field, valid]) => valid(input[field]))) return undefined;
  return { requestId: input['requestId'], ...Object.fromEntries(fields.map(([field]) => [field, input[field]])) } as EditSendInput;
}
