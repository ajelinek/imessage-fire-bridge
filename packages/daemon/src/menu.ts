// The menu-bar menu for each status ("Status Line", F003 overview Key Constraints): a disabled status line, a
// disabled detail line, the state's action item if it has one, then a separator and Quit. While linked, the
// cloud-copy section (F007) and then the Connected Apps section (F004 overview "Menu structure") sit before that
// separator. Also the confirmation alerts a revoke and (F007) a reset show, and (F008) the intent that opens the
// Captioning window. F017: the Linked
// menu's "Open Bridge Panel…", right after the detail line, opens the tray popover. F019: right after it, the Linked
// menu's "Pause All Sends" checkbox, checked while every send is paused, asks for the opposite state (not known counts
// as not paused). F023: right after it, the Linked menu's status section (status-menu.ts), given the status; the
// attention icon while an attention source is active, and a tooltip naming each source, a recommended reset and the
// pause; menuSectionsFor builds every section from the core, for main.ts and the tests alike. F027: every state's menu
// offers "Run Health Check…" (Linked: right after "Open Bridge Panel…"; elsewhere right after the state's action, or its
// detail line), which opens the tray popover on the Health Check panel. Pure, so each state is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import { compareApiVersions } from '../../function/src/api-contract.js';
import type { AppStatus } from './app-status.js';
import type { BridgeApp } from './app.js';
import type { ConnectedApp, ConnectedAppsView } from './connected-apps.js';
import { HEALTH_CHECK_PANEL_ID } from './health-check-panel.js';
import type { CloudCopyView } from './history-state.js';
import { attentionPhrases, statusItems, type StatusSection } from './status-menu.js';
import { statusView, type StatusCore } from './status-view.js';

/**
 * The template icon variant: hollow envelope while signed out or signing in, solid once linked, and solid with a
 * dot badge at top right, set off from the envelope by a clear ring, whenever the app needs attention.
 */
export type MenuIcon = 'outline' | 'solid' | 'attention';
export type MenuView = { items: MenuItemConstructorOptions[]; tooltip: string; icon: MenuIcon };
/** What the menu's actions do; main.ts wires them to Electron. */
export type MenuIntents = {
  quit(): void;
  signIn(): void;
  reopenSignIn(): void;
  unlockKeychain(): void;
  revoke(app: ConnectedApp): void;
  resetCloudCopy(): void;
  openCaptioning(): void;
  /** Opens the tray popover (F023: on the panel with this id, when given). */
  openPopover(panelId?: string): void;
  setSendsPaused(paused: boolean): void;
};
/**
 * What the Linked menu's Connected Apps section is built from: the core's view (no section when undefined), the ids of
 * the apps being revoked, the time now, and the locale and time zone its dates are written in (the system's when
 * omitted; tests pin them).
 */
export type ConnectedAppsSection = {
  view: ConnectedAppsView | undefined;
  revoking?: ReadonlySet<string>;
  nowMs: number;
  locale?: string;
  timeZone?: string;
};
/**
 * A confirmation alert, as Electron's dialog.showMessageBox takes it (a warning for a reset, F007); it answers with the
 * index of the button chosen.
 */
export type ConfirmAlert = { type: 'none' | 'warning'; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number };
/**
 * What the menu's sections are built from beyond the status: the Connected Apps section (F004), the cloud copy's view
 * (F007), (F019) whether every send is paused (not known when undefined), and (F023) the status section; each one
 * absent shows none.
 */
export type MenuSections = { connectedApps?: ConnectedAppsSection; cloudCopy?: CloudCopyView; sendsPaused?: boolean; status?: StatusSection | undefined };
/** The time now and the locale and time zone the menu's dates are written in (the system's when omitted; tests pin them). */
export type MenuClock = Pick<ConnectedAppsSection, 'nowMs' | 'locale' | 'timeZone'>;
/** The core the menu's sections are built from (main.ts's BridgeApp). */
export type MenuCore = Pick<BridgeApp, 'connectedApps' | 'revoking' | 'cloudCopy'> & StatusCore;
type MenuDates = { date(epochMs: number): string; time(epochMs: number): string };

/**
 * Each icon's @1x file in the package's assets folder; Electron loads the @2x file beside it, and the
 * Template suffix makes it a template image (black plus alpha, tinted by the system).
 */
export const MENU_ICON_FILES: Readonly<Record<MenuIcon, string>> = {
  outline: 'envelopeOutlineTemplate.png',
  solid: 'envelopeSolidTemplate.png',
  attention: 'envelopeAttentionTemplate.png',
};

type FixedCopyState = Exclude<AppStatus['state'], 'linked' | 'apiMismatch'>;
type ActionIntent = Exclude<keyof MenuIntents, 'quit' | 'revoke' | 'resetCloudCopy' | 'openCaptioning' | 'openPopover' | 'setSendsPaused'>;
/** A state's menu copy and icon; a state without an action offers only Quit. */
type MenuCopy = { statusLine: string; detailLine: string; icon: MenuIcon; action?: { label: string; intent: ActionIntent } };

const APP_TITLE = 'iMessage Fire Bridge';
// The Linked menu's item that opens the tray popover (F017).
const POPOVER_LABEL = 'Open Bridge Panel…';
// Every state's item that opens the tray popover on the Health Check panel (F027).
const HEALTH_CHECK_LABEL = 'Run Health Check…';
// The Linked menu's checkbox that pauses and resumes every send (F019).
const PAUSE_LABEL = 'Pause All Sends';
// The Linked tooltip's parts for a recommended reset (F007) and (F023) a pause.
const RESET_NOTE = 'reset recommended';
const PAUSED_NOTE = 'sending paused';
// The Connected Apps section's copy (F004 overview "New strings").
const SECTION_LABEL = 'Connected Apps';
const VIEW_LINES = { loading: 'Loading…', empty: 'No connected apps', failed: 'Couldn’t load connected apps', refreshFailed: 'Couldn’t refresh connected apps' };
const UNNAMED_APP = 'Unnamed app';
// A longer display name keeps its first MAX_NAME_LENGTH - 1 characters and an ellipsis.
const MAX_NAME_LENGTH = 40;
const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
// The fixed copy for each state other than Linked, whose detail names the host, and an API mismatch, whose lines
// name the side to update and both API versions (F003 overview's menu copy table): Signed out and Signing in show
// the outline icon, and every Needs-attention state the attention icon.
const FIXED_COPY_MENUS: Readonly<Record<FixedCopyState, MenuCopy>> = {
  signedOut: {
    statusLine: 'Signed out',
    detailLine: 'Sign in to link this Mac to the bridge.',
    icon: 'outline',
    action: { label: 'Sign In…', intent: 'signIn' },
  },
  signingIn: {
    statusLine: 'Signing in…',
    detailLine: 'Finish in your browser.',
    icon: 'outline',
    action: { label: 'Open Sign-In Page Again…', intent: 'reopenSignIn' },
  },
  bridgeUnreachable: {
    statusLine: 'Needs attention: bridge unreachable',
    detailLine: 'Retrying on its own.',
    icon: 'attention',
  },
  networkDown: {
    statusLine: 'Needs attention: network down',
    detailLine: 'Retrying when the network is back.',
    icon: 'attention',
  },
  keychainLocked: {
    statusLine: 'Needs attention: keychain locked',
    detailLine: 'Enter the keychain password when macOS asks.',
    icon: 'attention',
    action: { label: 'Unlock Keychain…', intent: 'unlockKeychain' },
  },
};
// The revoke alert's buttons: Revoke is the default (Return), Cancel the cancel button (Escape).
const REVOKE_BUTTONS = ['Revoke', 'Cancel'];
// The failed-revoke alert's only button, both its default (Return) and its cancel button (Escape).
const OK_BUTTONS = ['OK'];
// The reset alert's buttons (F007): Cancel is both its default (Return) and its cancel button (Escape).
const RESET_BUTTONS = ['Cancel', 'Reset'];
/** The index of the reset alert's Reset button, the only one that starts a reset. */
export const RESET_CHOSEN = RESET_BUTTONS.indexOf('Reset');
// The Linked menu's prompt line while a reset is recommended (F007 TS007).
const RESET_PROMPT = 'Cloud copy may be out of date. Reset recommended.';
// A sign-in the bridge ended (revoked, or expired) keeps Signed out's status line, icon and action, with this detail.
const BRIDGE_ENDED_DETAIL_LINE = 'The bridge ended this sign-in.';

/**
 * The menu for this status; while linked, with the cloud-copy section for this view (none when undefined), and while a
 * reset is recommended (F007 TS007), the attention icon and a tooltip that says so; while linked, "Pause All Sends"
 * checked when sendsPaused is true (F019); while linked (F023), the status section after it, the attention icon while
 * a source is active, and the tooltip naming each source, then a recommended reset, then the pause; and in every state (F027), "Run Health Check…" after "Open Bridge Panel…" or the state's action (or
 * detail line).
 */
export function menuFor(status: AppStatus, intents: MenuIntents, sections: MenuSections = {}): MenuView {
  const { connectedApps, cloudCopy, sendsPaused } = sections;
  const { statusLine, detailLine, icon, actions } = describe(status, intents);
  const linked = status.state === 'linked';
  const notes = linked ? linkedNotes(sections) : { parts: [], attention: false };
  return {
    items: [
      disabledLine(statusLine),
      disabledLine(detailLine),
      ...actions,
      ...(linked
        ? [
            { label: POPOVER_LABEL, click: () => intents.openPopover() },
            healthCheckItem(intents),
            pauseItem(sendsPaused === true, intents),
            ...statusItems(sections.status, intents),
            ...cloudCopyItems(cloudCopy, intents),
            ...sectionItems(connectedApps, intents),
          ]
        : [healthCheckItem(intents)]),
      { type: 'separator' },
      // Quit exits 0, so the LaunchAgent's KeepAlive leaves the app quit until the next login.
      { label: `Quit ${APP_TITLE}`, accelerator: 'Command+Q', click: () => intents.quit() },
    ],
    tooltip: [`${APP_TITLE}: ${statusLine}`, ...notes.parts].join(', '),
    icon: notes.attention ? 'attention' : icon,
  };
}

/**
 * The Linked menu's tooltip parts after its status, in order (the active attention sources, a recommended reset, the
 * pause), and whether it needs attention: a source active or a reset recommended (F007); never the pause.
 */
function linkedNotes({ cloudCopy, sendsPaused, status }: MenuSections): { parts: string[]; attention: boolean } {
  const sources = attentionPhrases(status);
  const prompted = cloudCopy?.resetRecommended === true;
  const parts = [...sources, ...(prompted ? [RESET_NOTE] : []), ...(sendsPaused === true ? [PAUSED_NOTE] : [])];
  return { parts, attention: prompted || sources.length > 0 };
}

/**
 * The Linked menu's cloud-copy section (F007): its line, the prompt while a reset is recommended, "Reset Cloud Copy…"
 * (disabled only while a reset's wipe runs), then (F008) "Attachment Captioning…"; none until the state is known.
 */
function cloudCopyItems(view: CloudCopyView | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (view === undefined) return [];
  const line = view.kind === 'loading' ? `Loading history… ${view.percent}%` : view.kind === 'resetting' ? 'Resetting cloud copy…' : 'Cloud copy up to date';
  return [
    { type: 'separator' },
    disabledLine(line),
    ...(view.resetRecommended ? [disabledLine(RESET_PROMPT)] : []),
    { label: 'Reset Cloud Copy…', enabled: view.kind !== 'resetting', click: () => intents.resetCloudCopy() },
    { label: 'Attachment Captioning…', click: () => intents.openCaptioning() },
  ];
}

/**
 * The menu's sections from the core, as main.ts builds them for each menu (and the tests read): the Connected Apps
 * section with its dates read against `nowMs` in this locale and time zone (the system's when omitted), the cloud copy,
 * whether every send is paused, and (F023) the status section while linked, its date read the same way.
 */
export function menuSectionsFor(core: MenuCore, clock: MenuClock): MenuSections {
  const connectedApps = { view: core.connectedApps, revoking: core.revoking, ...clock };
  const view = statusView(core);
  return { connectedApps, cloudCopy: core.cloudCopy, sendsPaused: core.sendPause.paused, status: view && { ...view, ...clock } };
}

/** The alert that confirms revoking this app (F004 overview "Revoke alert"); Revoke is its default button. */
export function revokeAlert(app: ConnectedApp): ConfirmAlert {
  const name = displayName(app.name);
  const { message, detail } = app.isThisCaller
    ? {
        message: 'Revoke this Mac?',
        detail: 'This Mac signs out of the bridge right away and stops receiving send requests. To link it again, choose Sign In… from this menu.',
      }
    : {
        message: `Revoke “${name}”?`,
        detail: `${name} is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again.`,
      };
  return { type: 'none', message, detail, buttons: REVOKE_BUTTONS, defaultId: 0, cancelId: 1 };
}

/** The alert that confirms resetting the cloud copy (F007); Cancel is its default button. */
export function resetAlert(): ConfirmAlert {
  return {
    type: 'warning',
    message: 'Reset the cloud copy?',
    detail:
      'Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed.',
    buttons: RESET_BUTTONS,
    defaultId: 0,
    cancelId: 0,
  };
}

/**
 * The alert after this app's revoke failed (F004 overview "After a revoke"): it says the app is still connected (this
 * Mac: still linked) and why, offline or the bridge didn't answer; OK is its only button.
 */
export function revokeFailedAlert(app: ConnectedApp, offline: boolean): ConfirmAlert {
  const name = displayName(app.name);
  const { message, stillThere } = app.isThisCaller
    ? { message: 'Couldn’t revoke this Mac', stillThere: 'this Mac is still linked' }
    : { message: `Couldn’t revoke “${name}”`, stillThere: `${name} is still connected` };
  const detail = offline
    ? `This Mac is offline, so ${stillThere}. Try again when the network is back.`
    : `The bridge didn’t answer, so ${stillThere}. Try again in a moment.`;
  return { type: 'none', message, detail, buttons: OK_BUTTONS, defaultId: 0, cancelId: 0 };
}

function describe(
  status: AppStatus,
  intents: MenuIntents,
): { statusLine: string; detailLine: string; icon: MenuIcon; actions: MenuItemConstructorOptions[] } {
  const { statusLine, detailLine, icon, action } = menuCopy(status);
  const actions = action ? [{ label: action.label, click: () => intents[action.intent]() }] : [];
  return { statusLine, detailLine, icon, actions };
}

/** The status's copy and icon: fixed, except where it names the host, the API versions, or who ended the sign-in. */
function menuCopy(status: AppStatus): MenuCopy {
  switch (status.state) {
    case 'linked':
      return { statusLine: 'Linked', detailLine: `Bridge: ${status.host}`, icon: 'solid' };
    case 'apiMismatch':
      return apiMismatchCopy(status);
    case 'signedOut':
      return status.reason === 'bridgeEnded' ? { ...FIXED_COPY_MENUS.signedOut, detailLine: BRIDGE_ENDED_DETAIL_LINE } : FIXED_COPY_MENUS.signedOut;
    default:
      return FIXED_COPY_MENUS[status.state];
  }
}

/** A mismatch names the older side, the one to update (the versions differ, so one is older), and both API versions. */
function apiMismatchCopy({ appVersion, bridgeVersion }: Extract<AppStatus, { state: 'apiMismatch' }>): MenuCopy {
  const fix = compareApiVersions(appVersion, bridgeVersion) === 'update-app' ? 'update the app' : 'redeploy the bridge';
  return { statusLine: `Needs attention: ${fix}`, detailLine: `App API v${appVersion}, bridge API v${bridgeVersion}.`, icon: 'attention' };
}

/** "Run Health Check…" (F027): opens the tray popover on the Health Check panel, in every state; it runs nothing. */
function healthCheckItem(intents: MenuIntents): MenuItemConstructorOptions {
  return { label: HEALTH_CHECK_LABEL, click: () => intents.openPopover(HEALTH_CHECK_PANEL_ID) };
}

/** The "Pause All Sends" checkbox (F019): checked while paused; choosing it asks for the opposite. */
function pauseItem(paused: boolean, intents: MenuIntents): MenuItemConstructorOptions {
  return { label: PAUSE_LABEL, type: 'checkbox', checked: paused, click: () => intents.setSendsPaused(!paused) };
}

/** The Connected Apps section: a separator, the disabled label, then the app rows or the view's line. */
function sectionItems(section: ConnectedAppsSection | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (section?.view === undefined) return [];
  return [{ type: 'separator' }, disabledLine(SECTION_LABEL), ...viewItems(section.view, section, intents)];
}

function viewItems(view: ConnectedAppsView, section: ConnectedAppsSection, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (view.kind !== 'loaded') return [disabledLine(VIEW_LINES[view.kind])];
  const rows = view.apps.length === 0 ? [disabledLine(VIEW_LINES.empty)] : appRows(view.apps, section, intents);
  return view.refreshFailed ? [...rows, disabledLine(VIEW_LINES.refreshFailed)] : rows;
}

function disabledLine(label: string): MenuItemConstructorOptions {
  return { label, enabled: false };
}

/**
 * Other apps by last use (newest first; ties by name A–Z, then newest connection), this Mac last. Each row opens a
 * submenu: its disabled connected date, a separator and "Revoke…"; a row being revoked reads "revoking…", disabled,
 * with no submenu.
 */
function appRows(apps: ConnectedApp[], section: ConnectedAppsSection, intents: MenuIntents): MenuItemConstructorOptions[] {
  const dates = menuDates(section);
  const named = apps.map((app) => ({ app, name: displayName(app.name) }));
  const others = named.filter(({ app }) => !app.isThisCaller).sort((a, b) => b.app.lastUsedAt - a.app.lastUsedAt || a.name.localeCompare(b.name) || b.app.connectedAt - a.app.connectedAt);
  const thisMac = named.filter(({ app }) => app.isThisCaller);
  const tags = duplicateTags(named, dates);
  return [...others, ...thisMac].map(({ app, name }): MenuItemConstructorOptions => {
    const label = `${name}${tags.get(app) ?? ''}`;
    if (section.revoking?.has(app.id)) return disabledLine(`${label} — revoking…`);
    return {
      label: `${label} — ${app.isThisCaller ? 'this Mac' : lastUsedText(section.nowMs - app.lastUsedAt)}`,
      submenu: [disabledLine(`Connected ${dates.date(app.connectedAt)}`), { type: 'separator' }, { label: 'Revoke…', click: () => intents.revoke(app) }],
    };
  });
}

/** The name as rows and alerts show it: no control characters, at most MAX_NAME_LENGTH characters, never empty. */
function displayName(name: string | null): string {
  const characters = [...(name ?? '').replace(/\p{Cc}/gu, '').trim()];
  if (characters.length === 0) return UNNAMED_APP;
  return characters.length > MAX_NAME_LENGTH ? `${characters.slice(0, MAX_NAME_LENGTH - 1).join('')}…` : characters.join('');
}

/**
 * Rows sharing a display name tell apart by their connected date: every one but this Mac's adds " (connected <date>)",
 * or " (connected <date>, <time>)" when another tagged row of the name was connected the same day.
 */
function duplicateTags(named: { app: ConnectedApp; name: string }[], dates: MenuDates): Map<ConnectedApp, string> {
  const tags = new Map<ConnectedApp, string>();
  for (const { name } of named) {
    const group = named.filter((row) => row.name === name);
    const tagged = group.length > 1 ? group.filter(({ app }) => !app.isThisCaller).map(({ app }) => app) : [];
    for (const app of tagged) {
      const day = dates.date(app.connectedAt);
      const sameDay = tagged.some((other) => other !== app && dates.date(other.connectedAt) === day);
      tags.set(app, ` (connected ${sameDay ? `${day}, ${dates.time(app.connectedAt)}` : day})`);
    }
  }
  return tags;
}

/** How long ago the app was last used, rounded down (F004 overview "Row text"); a time ahead counts as the last hour. */
function lastUsedText(elapsedMs: number): string {
  if (elapsedMs < HOUR_MS) return 'used in the last hour';
  if (elapsedMs < 2 * HOUR_MS) return 'used 1 hour ago';
  if (elapsedMs < DAY_MS) return `used ${Math.floor(elapsedMs / HOUR_MS)} hours ago`;
  if (elapsedMs < 2 * DAY_MS) return 'used yesterday';
  return `used ${Math.floor(elapsedMs / DAY_MS)} days ago`;
}

/**
 * Short month and day (with the year when it isn't this year), and the short time, in the clock's locale and time zone;
 * shared by the Connected Apps section and (F023) the status section.
 */
export function menuDates({ nowMs, locale, timeZone }: MenuClock): MenuDates {
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone, ...options });
  const year = format({ year: 'numeric' });
  const thisYear = year.format(nowMs);
  const dayInYear = format({ month: 'short', day: 'numeric' });
  const dayWithYear = format({ month: 'short', day: 'numeric', year: 'numeric' });
  const time = format({ timeStyle: 'short' });
  return {
    date: (epochMs) => (year.format(epochMs) === thisYear ? dayInYear : dayWithYear).format(epochMs),
    time: (epochMs) => time.format(epochMs),
  };
}
