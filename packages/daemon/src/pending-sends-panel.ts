// The tray popover's Pending Sends panel, main side (F017): the owner reviews, edits and cancels the open send requests.
// Its snapshot is the bridge's own list (outbox.listPending, through the core's bridge calls): the one owner of the list
// is the bridge, and the panel only refetches it when the popover opens, on every change to the open requests while
// linked, on becoming linked, and on the page's Try Again; at most one fetch runs, with one more after it when asked
// meanwhile. Outside Linked the snapshot says so. The page's edit and cancel are checked here (their shape: a requestId,
// and an edit's text, recipient and time as strings, the time null to send now), never trusted, sent to the bridge with
// only the fields given, and answered with "Saved" or "Cancelled", or why not: the bridge's own refusal message, or a
// fixed one. Every answer refetches the list. F019: a loaded snapshot also says whether every send is paused (the core's
// send pause), and every change of that refetches it. Nothing here logs, so no recipient or text reaches a log.
import type { CancelAnswer, EditAnswer, PendingSend } from '../../function/src/pending-sends.js';
import type { EditSendInput } from '../../function/src/router.js';
import type { AppStatus, BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';
import { cancelSend, editSend, listPendingSends } from './trpc.js';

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
export type PendingSendsSnapshot =
  | { state: 'notLinked' }
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'loaded'; sends: PendingSend[]; hasMore: boolean; paused: boolean };
/** The answer to an edit or cancel: whether it changed the request, and the line the page shows. */
export type IntentAnswer = { ok: boolean; message: string };
/** The core the panel reads its status from and makes its bridge calls through. */
export type PendingSendsCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus' | 'onOutboxChange' | 'sendPause'>;

const SAVED: IntentAnswer = { ok: true, message: 'Saved' };
const CANCELLED: IntentAnswer = { ok: true, message: 'Cancelled' };
const NOT_LINKED: IntentAnswer = { ok: false, message: 'This Mac isn’t linked to a bridge. Link it from the menu bar menu.' };
const CHECK_INPUT = 'Check the recipient, message and time, then try again.';
const NOT_SENT: IntentAnswer = { ok: false, message: CHECK_INPUT };
const LOAD_FAILED = 'The bridge didn’t answer. Try again in a moment.';
const CALL_FAILED = 'Couldn’t reach the bridge. Try again in a moment.';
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
  const panel = new PendingSendsPanel(core);
  return {
    snapshotChannel: PENDING_SENDS_CHANNELS.snapshot,
    intents: {
      [PENDING_SENDS_CHANNELS.edit]: (input) => panel.edit(input),
      [PENDING_SENDS_CHANNELS.cancel]: (input) => panel.cancel(input),
      [PENDING_SENDS_CHANNELS.refresh]: () => panel.refresh(),
    },
    start: (publish) => panel.start(publish),
    opened: () => panel.refresh(),
  };
}

class PendingSendsPanel {
  private publish: (snapshot: PendingSendsSnapshot) => void = () => {};
  // Whether the core is linked, as last published; undefined until started.
  private linked: boolean | undefined;
  // The fetch in progress, and whether another was asked for meanwhile.
  private fetching: Promise<void> | undefined;
  private again = false;

  constructor(private readonly core: PendingSendsCore) {}

  start(publish: (snapshot: PendingSendsSnapshot) => void): void {
    this.publish = publish;
    this.core.onStatus((status) => this.statusChanged(status));
    this.core.onOutboxChange(() => this.refresh());
    this.core.sendPause.onChange(() => this.refresh());
    this.statusChanged(this.core.status);
  }

  /** Fetches the bridge's list while linked (or once more after the fetch in progress). */
  refresh(): void {
    if (this.linked !== true) return;
    if (this.fetching !== undefined) {
      this.again = true;
      return;
    }
    this.fetching = this.fetchUntilCurrent().finally(() => {
      this.fetching = undefined;
    });
  }

  edit(input: unknown): Promise<IntentAnswer> {
    const edit = editInput(input);
    if (edit === undefined) return Promise.resolve(NOT_SENT);
    return this.change((options) => editSend(options, edit), SAVED);
  }

  cancel(input: unknown): Promise<IntentAnswer> {
    if (!isRecord(input) || !isString(input['requestId'])) return Promise.resolve(NOT_SENT);
    const requestId = input['requestId'];
    return this.change((options) => cancelSend(options, requestId), CANCELLED);
  }

  // Becoming linked shows the list loading and fetches it; leaving Linked says so.
  private statusChanged(status: AppStatus | undefined): void {
    const linked = status?.state === 'linked';
    if (linked === this.linked) return;
    this.linked = linked;
    if (!linked) {
      this.publish({ state: 'notLinked' });
      return;
    }
    this.publish({ state: 'loading' });
    this.refresh();
  }

  private async fetchUntilCurrent(): Promise<void> {
    do {
      this.again = false;
      await this.fetchOnce();
    } while (this.again && this.linked === true);
  }

  private async fetchOnce(): Promise<void> {
    try {
      const { sends, hasMore } = await this.core.callBridge((options) => listPendingSends(options));
      if (this.linked === true) this.publish({ state: 'loaded', sends, hasMore, paused: this.core.sendPause.paused === true });
    } catch {
      if (this.linked === true) this.publish({ state: 'failed', message: LOAD_FAILED });
    }
  }

  // Makes the change through the bridge while linked: this answer when it changed the request, else why not; then
  // refetches the list.
  private async change(call: (options: BridgeCallOptions) => Promise<EditAnswer | CancelAnswer>, done: IntentAnswer): Promise<IntentAnswer> {
    if (this.core.status?.state !== 'linked') return NOT_LINKED;
    try {
      const answer = await this.core.callBridge(call);
      return answer.changed ? done : { ok: false, message: answer.message };
    } catch (error) {
      return { ok: false, message: (error instanceof BridgeRefusalError ? REFUSALS[error.status] : undefined) ?? CALL_FAILED };
    } finally {
      this.refresh();
    }
  }
}

// The page's edit as the bridge takes it, with only the fields given; undefined when its shape is not an edit's.
function editInput(input: unknown): EditSendInput | undefined {
  if (!isRecord(input) || !isString(input['requestId'])) return undefined;
  const fields = Object.entries(EDIT_FIELDS).filter(([field]) => input[field] !== undefined);
  if (!fields.every(([field, valid]) => valid(input[field]))) return undefined;
  return { requestId: input['requestId'], ...Object.fromEntries(fields.map(([field]) => [field, input[field]])) } as EditSendInput;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
