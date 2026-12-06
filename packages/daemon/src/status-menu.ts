// The Linked menu's status section (F023), after "Pause All Sends": a separator, the disabled line saying when sync last
// confirmed a pass ("Last synced 3:42 PM", with the day when not today and the year when not this year, as the Connected
// Apps section writes its dates; "Not synced yet" before the first), the disabled counts line ("0 pending · 0
// scheduled"), then one line per active attention source in order: (F024) a permission lost, which opens the popover on
// the Permissions panel, sync failing (disabled), and a failed send not yet seen, which opens the popover on the History
// panel. Also each active source's tooltip phrase. Pure, so each state is
// tested without Electron; menu.ts places them.
import type { MenuItemConstructorOptions } from 'electron';
import { menuDates, type MenuClock, type MenuIntents } from './menu.js';
import { PERMISSIONS_PANEL_ID } from './permissions-panel.js';
import { SEND_HISTORY_PANEL_ID } from './send-history-panel.js';
import type { AttentionSource, StatusView } from './status-view.js';

/** What the section is built from: the status, with the time now and the locale and time zone its date is written in. */
export type StatusSection = StatusView & MenuClock;

const NOT_SYNCED = 'Not synced yet';
// Each attention source's line and tooltip phrase, in the menu's words.
const SOURCE_COPY: Readonly<Record<AttentionSource['id'], { tooltip: string; item: (intents: MenuIntents) => MenuItemConstructorOptions }>> = {
  permissionLost: {
    tooltip: 'a permission was lost',
    item: (intents) => ({ label: 'A permission was lost — Check Permissions…', click: () => intents.openPopover(PERMISSIONS_PANEL_ID) }),
  },
  syncError: { tooltip: 'messages aren’t syncing', item: () => ({ label: 'Messages aren’t syncing; retrying on its own', enabled: false }) },
  failedSends: { tooltip: 'a send failed', item: (intents) => ({ label: 'A send failed — Show in History…', click: () => intents.openPopover(SEND_HISTORY_PANEL_ID) }) },
};

/** The section for this status; none when there is no status (undefined). */
export function statusItems(section: StatusSection | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (section === undefined) return [];
  return [
    { type: 'separator' },
    { label: lastSyncedLine(section), enabled: false },
    { label: `${section.pending} pending · ${section.scheduled} scheduled`, enabled: false },
    ...section.attention.map(({ id }) => SOURCE_COPY[id].item(intents)),
  ];
}

/** Each active attention source's tooltip phrase, in order; none without a status. */
export function attentionPhrases(section: StatusSection | undefined): string[] {
  return section?.attention.map(({ id }) => SOURCE_COPY[id].tooltip) ?? [];
}

// "Last synced <time>" today, "Last synced <date>, <time>" another day; "Not synced yet" before the first pass.
function lastSyncedLine(section: StatusSection): string {
  if (section.lastSyncAt === undefined) return NOT_SYNCED;
  const dates = menuDates(section);
  const day = dates.date(section.lastSyncAt);
  const time = dates.time(section.lastSyncAt);
  return day === dates.date(section.nowMs) ? `Last synced ${time}` : `Last synced ${day}, ${time}`;
}
