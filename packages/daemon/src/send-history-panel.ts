// The tray popover's Send History panel, main side (F021): the owner reviews recent sends and who asked for them. Its
// snapshot is the bridge's own first page of the history (outbox.history: newest first, each request with its status,
// reason, attempts, text and requesting app), kept by bridge-list-feed.ts as the Pending Sends list is: refetched when
// the popover opens, on every change to the open requests while linked (a send finishing is one), on becoming linked,
// and on the page's Try Again. Read-only: refresh is its one intent. Nothing here logs, so no recipient or text reaches a
// log.
import type { SendHistory } from '../../function/src/send-history.js';
import { BridgeListFeed, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { PopoverPanel } from './popover-window.js';
import { listSendHistory } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its refresh intent (named again in popover-preload.cts's PANELS table). */
export const SEND_HISTORY_CHANNELS = { snapshot: 'send-history:snapshot', refresh: 'send-history:refresh' } as const;
/** What the panel shows: not linked, the first page loading, a page that couldn't be fetched, or the bridge's page. */
export type SendHistorySnapshot = BridgeListSnapshot<SendHistory>;

/** The failed snapshot's fixed message (bridge-list-feed.ts's, shared by every panel): it never quotes the failure. */
export { LOAD_FAILED };

/** The Send History panel on this core, for the popover's controller (popover-window.ts). */
export function sendHistoryPanel(core: BridgeListCore): PopoverPanel {
  return new BridgeListFeed(core, (options) => listSendHistory(options), LOAD_FAILED).panel(SEND_HISTORY_CHANNELS);
}
