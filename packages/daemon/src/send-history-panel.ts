// The tray popover's Send History panel, main side (F021): the owner reviews recent sends and who asked for them. Its
// snapshot is the bridge's own first page of the history (outbox.history: newest first, each request with its status,
// reason, attempts, text and requesting app), kept by bridge-list-feed.ts as the Pending Sends list is: refetched when
// the popover opens, on every change to the open requests while linked (a send finishing is one), on becoming linked,
// and on the page's Try Again. Read-only: refresh is its one intent. Nothing here logs, so no recipient or text reaches a
// log. F023: each page fetched goes to the core's failed sends (failed-sends.ts), and the page's seen intent (the newest
// failure it has shown the owner, shape-checked, never trusted) acknowledges failures up to it, which clears the menu
// bar's failed-send badge.
import type { SendHistory } from '../../function/src/send-history.js';
import type { BridgeApp } from './app.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';
import { listSendHistory } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its refresh and (F023) seen intents (named again in popover-preload.cts's PANELS table). */
export const SEND_HISTORY_CHANNELS = { snapshot: 'send-history:snapshot', refresh: 'send-history:refresh', seen: 'send-history:seen' } as const;
/** The panel's id, as its page registers it (renderer/panels/send-history.js), which the popover can be opened on (F023). */
export const SEND_HISTORY_PANEL_ID = 'send-history';
/** What the panel shows: not linked, the first page loading, a page that couldn't be fetched, or the bridge's page. */
export type SendHistorySnapshot = BridgeListSnapshot<SendHistory>;
/** The core the panel reads its status from and makes its bridge calls through, and (F023) its failed sends. */
export type SendHistoryCore = BridgeListCore & Pick<BridgeApp, 'failedSends'>;

/** The failed snapshot's fixed message (bridge-list-feed.ts's, shared by every panel): it never quotes the failure. */
export { LOAD_FAILED };

// The seen intent's one answer, whatever its input: the page learns nothing from it.
const SEEN = { ok: true } as const;

/** The Send History panel on this core, for the popover's controller (popover-window.ts). */
export function sendHistoryPanel(core: SendHistoryCore): PopoverPanel {
  const fetchHistory = async (options: BridgeCallOptions): Promise<SendHistory> => {
    const history = await listSendHistory(options);
    core.failedSends.observe(history);
    return history;
  };
  return new BridgeListFeed(core, fetchHistory, LOAD_FAILED).panel(SEND_HISTORY_CHANNELS, {
    [SEND_HISTORY_CHANNELS.seen]: (input) => {
      if (isRecord(input) && isString(input['through'])) core.failedSends.seen(input['through']);
      return SEEN;
    },
  });
}
