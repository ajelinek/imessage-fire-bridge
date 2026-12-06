// The tray popover's Status panel, main side (F023): the same status the Linked menu shows (status-view.ts), read-only
// and with no intents. It makes no bridge call, so it is not a bridge-list feed: it publishes the status at start and on
// every change of any part of it. Its snapshot says not linked outside Linked, or the status with its last sync as an
// ISO time (null before the first) and the pause as null while not known. The page announces changes between loaded
// snapshots on the shell's footer (renderer/panels/status.js). Nothing here logs.
import type { PopoverPanel } from './popover-window.js';
import { onStatusViewChange, statusView, type AttentionSource, type StatusCore } from './status-view.js';

/** The panel's IPC channel: its snapshot (named again in popover-preload.cts's PANELS table). */
export const STATUS_CHANNELS = { snapshot: 'status:snapshot' } as const;
/** What the panel shows: not linked, or the status. */
export type StatusSnapshot =
  | { state: 'notLinked' }
  | { state: 'loaded'; lastSyncAt: string | null; pending: number; scheduled: number; paused: boolean | null; attention: AttentionSource[] };

const NOT_LINKED: StatusSnapshot = { state: 'notLinked' };

/** The Status panel on this core, for the popover's controller (popover-window.ts). */
export function statusPanel(core: StatusCore): PopoverPanel {
  return {
    snapshotChannel: STATUS_CHANNELS.snapshot,
    intents: {},
    start: (publish) => {
      const show = (): void => publish(statusSnapshot(core));
      onStatusViewChange(core, show);
      show();
    },
  };
}

function statusSnapshot(core: StatusCore): StatusSnapshot {
  const view = statusView(core);
  if (view === undefined) return NOT_LINKED;
  const { lastSyncAt, paused, ...counts } = view;
  return { state: 'loaded', ...counts, lastSyncAt: lastSyncAt === undefined ? null : new Date(lastSyncAt).toISOString(), paused: paused ?? null };
}
