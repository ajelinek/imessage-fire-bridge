// The menu-bar status and its attention sources, derived from the owners of each part with no state of its own. Counts
// come from the link's live, unpaged open requests, not the Pending Sends panel's paged list. A new attention source
// needs its variant, a line in attentionOf, a subscription in onStatusViewChange, and copy in status-menu.ts.
import type { BridgeApp } from './app.js';

/** What needs the owner's attention, most blocking first. */
export type AttentionSource = { id: 'permissionLost' } | { id: 'noFullDiskAccess' } | { id: 'syncError' } | { id: 'failedSends' };
/** lastSyncAt is undefined before the first pass; paused is undefined when not known. */
export type StatusView = { lastSyncAt: number | undefined; pending: number; scheduled: number; paused: boolean | undefined; attention: AttentionSource[] };
export type StatusCore = Pick<
  BridgeApp,
  'status' | 'openSendRequests' | 'sendPause' | 'syncHealth' | 'failedSends' | 'permissions' | 'onStatus' | 'onOutboxChange' | 'onSyncHealth'
>;
type AttentionCore = Pick<StatusCore, 'syncHealth'> & { failedSends: Pick<StatusCore['failedSends'], 'active'>; permissions: Pick<StatusCore['permissions'], 'lost' | 'noFullDiskAccess'> };

const PENDING_STATUSES: ReadonlySet<unknown> = new Set(['queued', 'retry_wait', 'claimed', 'sending']);

export function attentionOf(core: AttentionCore): AttentionSource[] {
  const sources: AttentionSource[] = [];
  if (core.permissions.lost) sources.push({ id: 'permissionLost' });
  // Off from the start, which "lost" never shows; it is then why sync fails, so the retrying line is left out.
  else if (core.permissions.noFullDiskAccess) sources.push({ id: 'noFullDiskAccess' });
  if (core.syncHealth?.failing === true && !core.permissions.noFullDiskAccess) sources.push({ id: 'syncError' });
  if (core.failedSends.active) sources.push({ id: 'failedSends' });
  return sources;
}

/** Undefined unless linked. */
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
