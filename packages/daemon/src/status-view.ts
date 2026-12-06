// The menu-bar status and its attention sources (F023), derived from the owners that hold each part and holding no
// state of its own: whether the app is linked (app-status), the link's open send requests (every one, unpaged, kept live
// by the link's listener; not the Pending Sends panel's list, which is paged and refetched), whether every send is paused
// (send-pause.ts), the sync's health (sync-health.ts), the unseen failed sends (failed-sends.ts) and (F024) whether a
// permission seen granted in this run is lost (permissions.ts). The menu (status-menu.ts) and the popover's Status panel
// (status-panel.ts) both read it. This is the seam an attention source joins (F024's permission lost joined first): its
// variant in AttentionSource, its line in attentionOf, its subscription in onStatusViewChange, and its copy in
// status-menu.ts and renderer/panels/status.js.
import type { BridgeApp } from './app.js';

/** What needs the owner's attention, most blocking first. */
export type AttentionSource = { id: 'permissionLost' } | { id: 'syncError' } | { id: 'failedSends' };
/**
 * The status while linked: when sync last confirmed a pass (epoch ms; undefined before the first), the open requests
 * pending (queued, retrying, claimed or sending) and scheduled, whether every send is paused (undefined: not known), and
 * the active attention sources, in order.
 */
export type StatusView = { lastSyncAt: number | undefined; pending: number; scheduled: number; paused: boolean | undefined; attention: AttentionSource[] };
/** The core the status is derived from. */
export type StatusCore = Pick<
  BridgeApp,
  'status' | 'openSendRequests' | 'sendPause' | 'syncHealth' | 'failedSends' | 'permissions' | 'onStatus' | 'onOutboxChange' | 'onSyncHealth'
>;
/** What the attention sources are read from. */
type AttentionCore = Pick<StatusCore, 'syncHealth'> & { failedSends: Pick<StatusCore['failedSends'], 'active'>; permissions: Pick<StatusCore['permissions'], 'lost'> };

const PENDING_STATUSES: ReadonlySet<unknown> = new Set(['queued', 'retry_wait', 'claimed', 'sending']);

/**
 * The active attention sources, most blocking first: a permission lost, then sync failing persistently, then a failed
 * send not yet seen.
 */
export function attentionOf(core: AttentionCore): AttentionSource[] {
  const sources: AttentionSource[] = [];
  if (core.permissions.lost) sources.push({ id: 'permissionLost' });
  if (core.syncHealth?.failing === true) sources.push({ id: 'syncError' });
  if (core.failedSends.active) sources.push({ id: 'failedSends' });
  return sources;
}

/** The status while linked; undefined otherwise. */
export function statusView(core: StatusCore): StatusView | undefined {
  if (core.status?.state !== 'linked') return undefined;
  const statuses = [...core.openSendRequests.values()].map((request) => request['status']);
  return {
    lastSyncAt: core.syncHealth?.lastSyncedAt,
    pending: statuses.filter((status) => PENDING_STATUSES.has(status)).length,
    scheduled: statuses.filter((status) => status === 'scheduled').length,
    paused: core.sendPause.paused,
    attention: attentionOf(core),
  };
}

/** Calls the listener on each change to any part of the status, until the returned function is called. */
export function onStatusViewChange(core: StatusCore, listener: () => void): () => void {
  const changed = (): void => listener();
  const stops = [
    core.onStatus(changed),
    core.onOutboxChange(changed),
    core.sendPause.onChange(changed),
    core.onSyncHealth(changed),
    core.failedSends.onChange(changed),
    core.permissions.onChange(changed),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
