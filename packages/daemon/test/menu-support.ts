// Menu-reading helpers for the Mac app's core: the menu the tray would show for the app's current status, read as
// the owner sees it (lines, whether each can be chosen, whether a radio item is selected, submenus, icon, tooltip), and
// choosing from it; and (F007) the cloud-copy line it shows, recorded each time the core publishes a change to it (or
// anything else read from the menu then), whether "Rebuild Cloud Copy…" can be chosen, the "Rebuild Schedule" submenu
// with its selected choice, the cloud-copy section's lines, whether the rebuild prompt line shows, and the line outside
// Linked while a rebuild is unfinished; (F008) the Linked menu's "Attachment Captioning…" item, last in the cloud-copy
// section; (F017) its "Open Bridge Panel…" item, right after the "Bridge: <host>" line; and (F019) its "Pause All
// Sends" checkbox right after that, checked while the app holds sending as paused, wired to the app's send pause; and
// (F023) the Linked menu's status section right after it (its last-synced and counts lines and a line per attention
// source), the menu built with main.ts's own section builder (menuSectionsFor); and (F027) the "Run Health Check…" item
// every state's menu offers (Linked: right after "Open Bridge Panel…"; elsewhere right after the state's action, or its
// detail line). support.ts re-exports this module, so tests import these from there.
import type { MenuItemConstructorOptions } from 'electron';
import { expect, vi } from 'vitest';
import type { BridgeApp } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { menuFor, menuSectionsFor, type MenuIcon, type MenuIntents, type MenuView } from '../src/menu.js';

/**
 * One line of the menu as the owner reads it: its text ("(separator)" for a separator), whether it can be chosen,
 * whether it is selected (radio and checkbox items only), its shortcut and its submenu.
 */
export type MenuLine = { line: string; canBeChosen?: boolean; selected?: boolean; shortcut?: string; submenu?: MenuLine[] };
/** Intents that do nothing, for reading a menu (F027: and for a test to override the one it chooses). */
export const NO_INTENTS: MenuIntents = {
  quit: () => {},
  signIn: () => {},
  reopenSignIn: () => {},
  unlockKeychain: () => {},
  revoke: () => {},
  rebuild: () => {},
  setRebuildSchedule: () => {},
  openCaptioning: () => {},
  openPopover: () => {},
  setSendsPaused: () => {},
};
/** The "Rebuild Schedule" submenu's choices (F007), in order. */
export type ScheduleChoice = (typeof SCHEDULE_CHOICES)[number];
const SCHEDULE_CHOICES = ['Off', 'Weekly', 'Monthly'] as const;
/** The Linked menu's rebuild schedule submenu (F007). */
export const SCHEDULE_ITEM = 'Rebuild Schedule';
/** The "Rebuild Schedule" submenu with this choice selected (F007): "Off", "Weekly" and "Monthly", each of which can be chosen. */
export function scheduleSubmenu(selected: ScheduleChoice): MenuLine[] {
  return SCHEDULE_CHOICES.map((line) => ({ line, canBeChosen: true, selected: line === selected }));
}
/** The "Rebuild Schedule" submenu with no schedule chosen (F007): "Off", selected, then "Weekly" and "Monthly". */
export const DEFAULT_SCHEDULE_SUBMENU: MenuLine[] = scheduleSubmenu('Off');
/** The Linked menu's rebuild item (F007). */
export const REBUILD_ITEM = 'Rebuild Cloud Copy…';
/** The Linked menu's item that opens the Captioning window (F008), last in the cloud-copy section. */
export const CAPTIONING_ITEM = 'Attachment Captioning…';
/** The Linked menu's item that opens the tray popover (F017), right after the "Bridge: <host>" line. */
export const POPOVER_ITEM = 'Open Bridge Panel…';
/** The Linked menu's checkbox that pauses and resumes all sends (F019), right after "Open Bridge Panel…". */
export const PAUSE_ITEM = 'Pause All Sends';
/** The item every state's menu offers that opens the tray popover on the Health Check panel (F027). */
export const HEALTH_CHECK_ITEM = 'Run Health Check…';
/** The status section's last-synced line (F023): "Last synced <time>", or "Not synced yet" before the first pass. */
export const LAST_SYNCED_LINE = /^(?:Last synced .+|Not synced yet)$/;
/** The status section's counts line with nothing pending or scheduled (F023). */
export const NOTHING_PENDING = countsLine(0, 0);
/** The status section's line while sync fails persistently (F023), which cannot be chosen. */
export const SYNC_ERROR_LINE = 'Messages aren’t syncing; retrying on its own';
/** The status section's line while a failed send is unseen (F023), which opens the popover on History. */
export const FAILED_SEND_LINE = 'A send failed — Show in History…';
/** The status section's first attention line while a permission seen allowed is lost (F024), which opens the popover on Permissions. */
export const PERMISSION_LOST_LINE = 'A permission was lost — Check Permissions…';
/** The status section's counts line (F023): "<n> pending · <m> scheduled". */
export function countsLine(pending: number, scheduled: number): string {
  return `${pending} pending · ${scheduled} scheduled`;
}
/** The cloud-copy line once the cloud copy is up to date (F007). */
export const UP_TO_DATE = 'Cloud copy up to date';
/** The cloud-copy line while a rebuild removes the old copy (F007); a count of documents removed may follow. */
export const REMOVING = 'Rebuilding: removing old copy…';
/** The cloud-copy line while a history load runs (F007); capture group 1 is the percent. */
export const LOADING_LINE = /^Loading history… (\d+)%$/;
/** The cloud-copy line while a rebuild reloads the history (F007); capture group 1 is the percent. */
export const RELOADING_LINE = /^Rebuilding: reloading… (\d+)%$/;
/** The cloud-copy line while a rebuild removes the old copy, with a count (F007); capture group 1 is the en-US formatted count. */
export const REMOVED_LINE = /^Rebuilding: removing old copy… ([\d,]+) removed$/;
/** The number a cloud-copy line of this pattern shows in capture group 1 (a removed count, or a percent); NaN for a line of another kind. */
export function numberShown(line: string | undefined, pattern: RegExp): number {
  return Number((pattern.exec(line ?? '')?.[1] ?? 'NaN').replaceAll(',', ''));
}
/** The Linked menu's cloud-copy section when the cloud copy is up to date (F007, F008), after the Bridge line's separator. */
export const UP_TO_DATE_LINES: MenuLine[] = [
  { line: UP_TO_DATE, canBeChosen: false },
  { line: REBUILD_ITEM, canBeChosen: true },
  { line: SCHEDULE_ITEM, canBeChosen: true, submenu: DEFAULT_SCHEDULE_SUBMENU },
  { line: CAPTIONING_ITEM, canBeChosen: true },
];
// The cloud-copy line's texts (F007): a history load's percent, a rebuild's phase and progress, an unfinished rebuild
// resuming, or up to date.
const CLOUD_COPY_LINE =
  /^(?:Loading history… \d+%|Rebuilding: removing old copy…(?: [\d,]+ removed)?|Rebuilding: reloading… \d+%|Rebuild unfinished: resuming…|Cloud copy up to date)$/;
/** The Linked menu's prompt line while a rebuild is recommended (F007 overview "Menu"). */
export const REBUILD_PROMPT = 'Messages on this Mac changed. Rebuild recommended.';
/** The menu's line outside Linked while a rebuild is unfinished (F007 overview "Outside Linked", TS014). */
export const RESUMES_WHEN_LINKED = 'Rebuild unfinished: resumes when linked';
/**
 * The cloud-copy line in Linked while a rebuild is unfinished and waits: a saved phase found at start or resume with no
 * call confirmed since, or a failed wipe or push call waiting to retry (F007, TS005, TS012, TS013, TS014).
 */
export const RESUMING = 'Rebuild unfinished: resuming…';
/** The emulator build's bridge host, which the Linked menu names. */
export const LINKED_HOST = bridgeTarget('emulator').baseUrl.host;
/** The Connected Apps rows of Claude and Claude Code when each was last used within the hour (F004 specs). */
export const CLAUDE_ROW = 'Claude — used in the last hour';
export const CLAUDE_CODE_ROW = 'Claude Code — used in the last hour';
/** The detail line of the Signed out menu after the bridge ends the app's sign-in. */
export const BRIDGE_ENDED_DETAIL = 'The bridge ended this sign-in.';
/** The menu's dates and times are formatted for en-US in UTC (F004 specs). */
export const MENU_DATES = { locale: 'en-US', timeZone: 'UTC' } as const;

/** The menu's status and detail lines, and the menu-bar tooltip, for the app's current status. */
export function menuShown(app: BridgeApp): { lines: string[]; tooltip: string } {
  const { items, tooltip } = currentMenu(app, NO_INTENTS);
  return { lines: items.slice(0, 2).map((item) => item.label ?? ''), tooltip };
}

/** The menu-bar icon variant for the app's current status. */
export function menuIconShown(app: BridgeApp): MenuIcon {
  return currentMenu(app, NO_INTENTS).icon;
}

/**
 * The labels of the actions the menu offers for the app's current status, between the detail line and the first
 * separator, but for "Run Health Check…", which every state's menu offers (F027).
 */
export function menuActionsShown(app: BridgeApp): string[] {
  const { items } = currentMenu(app, NO_INTENTS);
  const labels = items.slice(2, items.findIndex((item) => item.type === 'separator')).map((item) => item.label ?? '');
  return labels.filter((label) => label !== HEALTH_CHECK_ITEM);
}

/** Every line of the menu for the app's current status, in order, with each submenu (MenuLine). */
export function menuLinesShown(app: BridgeApp): MenuLine[] {
  return menuLines(currentMenu(app, NO_INTENTS).items);
}

/** The menu lines these items show: a separator reads "(separator)"; an item can be chosen unless it is disabled. */
export function menuLines(items: MenuItemConstructorOptions[]): MenuLine[] {
  return items.map((item): MenuLine => {
    if (item.type === 'separator') return { line: '(separator)' };
    const line: MenuLine = { line: item.label ?? '', canBeChosen: item.enabled !== false };
    if (item.type === 'radio' || item.type === 'checkbox') line.selected = item.checked === true;
    if (item.accelerator !== undefined) line.shortcut = String(item.accelerator);
    if (Array.isArray(item.submenu)) line.submenu = menuLines(item.submenu);
    return line;
  });
}

/** Clicks this menu item as the owner would; throws when there is no item or it has no click handler. */
export function clickMenuItem(item: MenuItemConstructorOptions | undefined): void {
  if (!item?.click) throw new Error(`the menu item "${item?.label}" cannot be chosen`);
  // Electron passes the item, window and event; the menu's handlers use none of them.
  (item.click as () => void)();
}

/**
 * Clicks the enabled menu item with this label (given `submenuItem`, that item in its submenu), as the owner would;
 * resolves once the app has acted on it. "Attachment Captioning…" (F008) and "Open Bridge Panel…" (F017) open the window
 * the test gives, if any (F023: "A send failed — Show in History…" opens it on the panel it names); "Pause All Sends"
 * (F019) sets the app's send pause, as main.ts does.
 */
export async function chooseFromMenu(app: BridgeApp, label: string, submenuItem?: string, window?: { open(panelId?: string): void }): Promise<void> {
  const actions: Promise<void>[] = [];
  const { items } = currentMenu(app, {
    ...NO_INTENTS,
    quit: () => actions.push(app.quit()),
    signIn: () => actions.push(app.signIn()),
    reopenSignIn: () => actions.push(app.reopenSignIn()),
    unlockKeychain: () => actions.push(app.unlockKeychain()),
    revoke: (connected) => actions.push(app.revoke(connected)),
    rebuild: () => actions.push(app.rebuild()),
    setRebuildSchedule: (schedule) => app.rebuildSchedule?.choose(schedule),
    openCaptioning: () => window?.open(),
    openPopover: (panelId) => window?.open(panelId),
    setSendsPaused: (paused) => actions.push(app.sendPause.set(paused)),
  });
  const item = enabledItem(items, label);
  clickMenuItem(submenuItem === undefined ? item : enabledItem(Array.isArray(item.submenu) ? item.submenu : [], submenuItem));
  await Promise.all(actions);
}

/** The Connected Apps section's rows the menu shows: between its header and the next separator. */
export function appRowsShown(app: BridgeApp): MenuLine[] {
  const lines = menuLinesShown(app);
  const rows = lines.slice(lines.findIndex(({ line }) => line === 'Connected Apps') + 1);
  return rows.slice(0, rows.findIndex(({ line }) => line === '(separator)'));
}

/** An app row's submenu: "Connected <date>" (short month and day, with the year when it isn't this year), a separator, "Revoke…". */
export function appSubmenu(connectedAt: number, now: number): MenuLine[] {
  return [{ line: `Connected ${shortDate(connectedAt, now)}`, canBeChosen: false }, { line: '(separator)' }, { line: 'Revoke…', canBeChosen: true }];
}

/** A menu date: short month and day, with the year when it isn't `now`'s year, in the menu's pinned locale and time zone. */
export function shortDate(epochMs: number, now: number): string {
  const year = (ms: number) => new Date(ms).getUTCFullYear();
  const withYear = year(epochMs) === year(now) ? {} : { year: 'numeric' as const };
  return new Intl.DateTimeFormat(MENU_DATES.locale, { timeZone: MENU_DATES.timeZone, month: 'short', day: 'numeric', ...withYear }).format(epochMs);
}

/** A menu time (F023): the short time, in the menu's pinned locale and time zone. */
export function shortTime(epochMs: number): string {
  return new Intl.DateTimeFormat(MENU_DATES.locale, { timeZone: MENU_DATES.timeZone, timeStyle: 'short' }).format(epochMs);
}

/** Resolves once the Connected Apps section's rows read `rows`, in order, failing after `timeoutMs`. */
export function waitForAppRows(app: BridgeApp, rows: string[], timeoutMs: number): Promise<void> {
  return vi.waitFor(() => expect(appRowsShown(app).map(({ line }) => line)).toEqual(rows), { timeout: timeoutMs, interval: 50 });
}

/** The Linked menu's "Pause All Sends" line (F019), with whether it is checked (selected); undefined when it shows none. */
export function pauseItemShown(app: BridgeApp): MenuLine | undefined {
  return menuLinesShown(app).find(({ line }) => line === PAUSE_ITEM);
}

/**
 * The Linked menu's status section (F023): its lines after "Pause All Sends" and the separator below it, up to the next
 * separator ("Last synced <time>", the counts line, then a line per attention source); none outside Linked.
 */
export function statusSectionShown(app: BridgeApp): MenuLine[] {
  const lines = menuLinesShown(app);
  const pause = lines.findIndex(({ line }) => line === PAUSE_ITEM);
  if (pause < 0 || lines[pause + 1]?.line !== '(separator)') return [];
  const section = lines.slice(pause + 2);
  return section.slice(0, section.findIndex(({ line }) => line === '(separator)'));
}

/**
 * Resolves once the whole Linked menu reads, in order, "Linked", "Bridge: <host>", "Open Bridge Panel…" (F017), "Run
 * Health Check…" (F027), "Pause All Sends" (F019), a separator, the status section with nothing pending or scheduled
 * and no attention line (F023; its last-synced line by pattern), a separator, the cloud-copy section while the cloud
 * copy is up to date (F007), a separator, "Connected Apps", these section rows, a separator and "Quit iMessage Fire
 * Bridge", each with whether it can be chosen; fails after `timeoutMs`.
 */
export function waitForLinkedMenu(app: BridgeApp, sectionRows: [string, boolean][], timeoutMs: number): Promise<void> {
  const separator = ['(separator)', undefined];
  const cloudCopy = UP_TO_DATE_LINES.map(({ line, canBeChosen }) => [line, canBeChosen]);
  const status = [[expect.stringMatching(LAST_SYNCED_LINE), false], [NOTHING_PENDING, false]];
  const header = [['Linked', false], [`Bridge: ${LINKED_HOST}`, false], [POPOVER_ITEM, true], [HEALTH_CHECK_ITEM, true], [PAUSE_ITEM, true], separator, ...status, separator, ...cloudCopy, separator, ['Connected Apps', false]];
  const lines = [...header, ...sectionRows, separator, ['Quit iMessage Fire Bridge', true]];
  return vi.waitFor(() => expect(menuLinesShown(app).map(({ line, canBeChosen }) => [line, canBeChosen])).toEqual(lines), { timeout: timeoutMs, interval: 50 });
}

/** The cloud-copy line the menu shows for the app's current status (F007), or undefined when it shows none. */
export function cloudCopyLineShown(app: BridgeApp): string | undefined {
  return menuLinesShown(app).find(({ line }) => CLOUD_COPY_LINE.test(line))?.line;
}

/** Resolves once the menu's cloud-copy line reads "Cloud copy up to date" (F007), failing after `timeoutMs`. */
export function waitForUpToDate(app: BridgeApp, timeoutMs: number): Promise<void> {
  return vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: timeoutMs, interval: 50 });
}

/** Whether the menu's "Rebuild Cloud Copy…" can be chosen (F007); undefined when the menu shows none. */
export function rebuildCanBeChosen(app: BridgeApp): boolean | undefined {
  return menuLinesShown(app).find(({ line }) => line === REBUILD_ITEM)?.canBeChosen;
}

/** The "Rebuild Schedule" submenu the menu shows (F007), read as the owner sees it; undefined when the menu shows none. */
export function scheduleSubmenuShown(app: BridgeApp): MenuLine[] | undefined {
  return menuLinesShown(app).find(({ line }) => line === SCHEDULE_ITEM)?.submenu;
}

/** Whether the menu shows the rebuild prompt line (F007 TS007). */
export function rebuildPromptShown(app: BridgeApp): boolean {
  return menuLinesShown(app).some(({ line }) => line === REBUILD_PROMPT);
}

/** The Linked menu's cloud-copy section (F007): from its cloud-copy line up to the next separator; none when it shows none. */
export function cloudCopySectionShown(app: BridgeApp): MenuLine[] {
  const lines = menuLinesShown(app);
  const start = lines.findIndex(({ line }) => CLOUD_COPY_LINE.test(line));
  if (start < 0) return [];
  const section = lines.slice(start);
  return section.slice(0, section.findIndex(({ line }) => line === '(separator)'));
}

/** What this reader reads from the app's menu each time the core publishes a change to the cloud copy's view, in order (F007). */
export function recordShown<T>(app: BridgeApp, read: (app: BridgeApp) => T): T[] {
  const shown: T[] = [];
  app.onCloudCopy(() => shown.push(read(app)));
  return shown;
}

/** The cloud-copy line the menu shows each time the core publishes a change to the cloud copy's view, in order (F007). */
export function recordCloudCopyLines(app: BridgeApp): (string | undefined)[] {
  return recordShown(app, cloudCopyLineShown);
}

/** When the app first publishes Signed out from now on, which the menu shows from that moment (F005, F007). */
export function whenSignedOut(app: BridgeApp): Promise<number> {
  return new Promise((resolve) => {
    const stopListening = app.onStatus(({ state }) => {
      if (state !== 'signedOut') return;
      stopListening();
      resolve(Date.now());
    });
  });
}

function enabledItem(items: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions {
  const item = items.find((candidate) => candidate.label === label && candidate.enabled !== false);
  if (!item) throw new Error(`the menu has no enabled "${label}" item`);
  return item;
}

function currentMenu(app: BridgeApp, intents: MenuIntents): MenuView {
  if (app.status === undefined) throw new Error('the app has published no status yet');
  return menuFor(app.status, intents, menuSectionsFor(app, { nowMs: Date.now(), ...MENU_DATES }));
}
