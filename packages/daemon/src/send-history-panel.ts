// The tray popover's Send History panel, main side: read-only recent sends and who asked for them. Each fetched page
// feeds the failed-send badge, which the page's seen intent clears. Nothing here logs, so no recipient or text reaches a log.
import type { SendHistory } from '../../function/src/send-history.js';
import type { BridgeApp } from './app.js';
import { BridgeListFeed, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** Named again in popover-preload.cts's PANELS table. */
export const SEND_HISTORY_CHANNELS = { snapshot: 'send-history:snapshot', refresh: 'send-history:refresh', seen: 'send-history:seen' } as const;
/** Must match the id renderer/panels/send-history.js registers. */
export const SEND_HISTORY_PANEL_ID = 'send-history';
export type SendHistorySnapshot = BridgeListSnapshot<SendHistory>;
export type SendHistoryCore = BridgeListCore & Pick<BridgeApp, 'failedSends'>;

// The same answer whatever the input: the page learns nothing from it.
const SEEN = { ok: true } as const;

export function sendHistoryPanel(core: SendHistoryCore): PopoverPanel {
  const fetchHistory = async (options: BridgeCallOptions): Promise<SendHistory> => {
    const history = await bridgeTrpc(options).outbox.history.query({});
    core.failedSends.observe(history);
    return history;
  };
  return new BridgeListFeed(core, fetchHistory, LOAD_FAILED).panel(SEND_HISTORY_CHANNELS, {
    [SEND_HISTORY_CHANNELS.seen]: () => {
      core.failedSends.seen();
      return SEEN;
    },
  });
}
