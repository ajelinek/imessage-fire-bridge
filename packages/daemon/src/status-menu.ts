// The Linked menu's status section: last sync, pending and scheduled counts, then one line per attention source, plus
// each source's tooltip phrase. Pure, so each state is tested without Electron; menu.ts places them.
import type { MenuItemConstructorOptions } from 'electron';
import { menuDates, type MenuClock, type MenuIntents } from './menu.js';
import { PERMISSIONS_PANEL_ID } from './permissions-panel.js';
import { SEND_HISTORY_PANEL_ID } from './send-history-panel.js';
import type { AttentionSource, StatusView } from './status-view.js';

export type StatusSection = StatusView & MenuClock;

const NOT_SYNCED = 'Not synced yet';
const SOURCE_COPY: Readonly<Record<AttentionSource['id'], { tooltip: string; item: (intents: MenuIntents) => MenuItemConstructorOptions }>> = {
  permissionLost: {
    tooltip: 'a permission was lost',
    item: (intents) => ({ label: 'A permission was lost — Check Permissions…', click: () => intents.openPopover(PERMISSIONS_PANEL_ID) }),
  },
  noFullDiskAccess: {
    tooltip: 'no Full Disk Access',
    item: (intents) => ({ label: 'No Full Disk Access: messages can’t sync or send — Check Permissions…', click: () => intents.openPopover(PERMISSIONS_PANEL_ID) }),
  },
  syncError: { tooltip: 'messages aren’t syncing', item: () => ({ label: 'Messages aren’t syncing; retrying on its own', enabled: false }) },
  failedSends: { tooltip: 'a send failed', item: (intents) => ({ label: 'A send failed — Show in History…', click: () => intents.openPopover(SEND_HISTORY_PANEL_ID) }) },
};

export function statusItems(section: StatusSection | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (section === undefined) return [];
  return [
    { type: 'separator' },
    { label: lastSyncedLine(section), enabled: false },
    { label: `${section.pending} pending · ${section.scheduled} scheduled`, enabled: false },
    ...section.attention.map(({ id }) => SOURCE_COPY[id].item(intents)),
  ];
}

export function attentionPhrases(section: StatusSection | undefined): string[] {
  return section?.attention.map(({ id }) => SOURCE_COPY[id].tooltip) ?? [];
}

// The date is shown only when the last sync was not today.
function lastSyncedLine(section: StatusSection): string {
  if (section.lastSyncAt === undefined) return NOT_SYNCED;
  const dates = menuDates(section);
  const day = dates.date(section.lastSyncAt);
  const time = dates.time(section.lastSyncAt);
  return day === dates.date(section.nowMs) ? `Last synced ${time}` : `Last synced ${day}, ${time}`;
}
