// The menu-bar menu for each status ("Status Line", F003 overview Key Constraints): a disabled status line, a
// disabled detail line, the state's action item if it has one, then a separator and Quit. While linked, the
// cloud-copy section (F007, cloud-copy-menu.ts) sits before that separator; outside Linked, an unfinished rebuild's
// line does (F007 TS014). Also the confirmation alert (F007) a rebuild shows, and (F008) the intent that opens the
// Captioning window. F017: the Linked
// menu's "Open Bridge Panel…", right after the detail line, opens the tray popover. F019: right after it, the Linked
// menu's "Pause All Sends" checkbox, checked while every send is paused, asks for the opposite state (not known counts
// as not paused). F023: right after it, the Linked menu's status section (status-menu.ts), given the status; the
// attention icon while an attention source is active, and a tooltip naming each source, a recommended rebuild and the
// pause; menuSectionsFor builds every section from the core, for main.ts and the tests alike. F027: every state's menu
// offers "Run Health Check…" (Linked: right after "Open Bridge Panel…"; elsewhere right after the state's action, or its
// detail line), which opens the tray popover on the Health Check panel. Pure, so each state is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import { compareApiVersions } from '../../function/src/api-contract.js';
import type { AppStatus, BridgeApp } from './app.js';
import { cloudCopyItems, unlinkedCloudCopyItems, type CloudCopySection } from './cloud-copy-menu.js';
import { HEALTH_CHECK_PANEL_ID } from './health-check-panel.js';
import type { RebuildSchedule } from './rebuild-schedule.js';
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
  rebuild(): void;
  setRebuildSchedule(schedule: RebuildSchedule): void;
  openCaptioning(): void;
  /** Opens the tray popover (F023: on the panel with this id, when given). */
  openPopover(panelId?: string): void;
  setSendsPaused(paused: boolean): void;
};
/**
 * A confirmation alert, as Electron's dialog.showMessageBox takes it (a warning for a rebuild, F007); it answers with the
 * index of the button chosen.
 */
export type ConfirmAlert = { type: 'none' | 'warning'; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number };
/**
 * What the menu's sections are built from beyond the status: the cloud copy's view and schedule (F007), (F019) whether
 * every send is paused (not known when undefined), and (F023) the status section; each one absent shows none.
 */
export type MenuSections = { cloudCopy?: CloudCopySection; sendsPaused?: boolean; status?: StatusSection | undefined };
/** The time now and the locale and time zone the menu's dates are written in (the system's when omitted; tests pin them). */
export type MenuClock = { nowMs: number; locale?: string; timeZone?: string };
/** The core the menu's sections are built from (main.ts's BridgeApp). */
export type MenuCore = Pick<BridgeApp, 'cloudCopy' | 'rebuildSchedule'> & StatusCore;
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
type ActionIntent = Exclude<keyof MenuIntents, 'quit' | 'rebuild' | 'setRebuildSchedule' | 'openCaptioning' | 'openPopover' | 'setSendsPaused'>;
/** A state's menu copy and icon; a state without an action offers only Quit. */
type MenuCopy = { statusLine: string; detailLine: string; icon: MenuIcon; action?: { label: string; intent: ActionIntent } };

const APP_TITLE = 'iMessage Fire Bridge';
// The Linked menu's item that opens the tray popover (F017).
const POPOVER_LABEL = 'Open Bridge Panel…';
// Every state's item that opens the tray popover on the Health Check panel (F027).
const HEALTH_CHECK_LABEL = 'Run Health Check…';
// The Linked menu's checkbox that pauses and resumes every send (F019).
const PAUSE_LABEL = 'Pause All Sends';
// The Linked tooltip's parts for a recommended rebuild (F007) and (F023) a pause.
const REBUILD_NOTE = 'rebuild recommended';
const PAUSED_NOTE = 'sending paused';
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
// The rebuild alert's buttons (F007): Cancel is both its default (Return) and its cancel button (Escape); only Rebuild,
// the button at REBUILD_CHOSEN, starts a rebuild.
const REBUILD_BUTTONS = ['Cancel', 'Rebuild'];
/** The index of the rebuild alert's Rebuild button. */
export const REBUILD_CHOSEN = REBUILD_BUTTONS.indexOf('Rebuild');
// A sign-in the bridge ended (revoked, or expired) keeps Signed out's status line, icon and action, with this detail.
const BRIDGE_ENDED_DETAIL_LINE = 'The bridge ended this sign-in.';

/**
 * The menu for this status; while linked, with the cloud-copy section for this view and schedule (none when undefined),
 * and while a rebuild is recommended (F007 TS007), the attention icon and a tooltip that says so; outside Linked, with
 * an unfinished rebuild's line after the state's action (or detail line), keeping the state's icon and tooltip (TS014);
 * while linked, "Pause All Sends" checked when sendsPaused is true (F019); while linked (F023), the status section
 * after it, the attention icon while a source is active, and the tooltip naming each source, then a recommended rebuild,
 * then the pause; and in every state (F027), "Run Health Check…" after "Open Bridge Panel…" or the state's action (or
 * detail line).
 */
export function menuFor(status: AppStatus, intents: MenuIntents, sections: MenuSections = {}): MenuView {
  const { cloudCopy, sendsPaused } = sections;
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
          ]
        : [healthCheckItem(intents), ...unlinkedCloudCopyItems(cloudCopy)]),
      { type: 'separator' },
      // Quit exits 0, so the LaunchAgent's KeepAlive leaves the app quit until the next login.
      { label: `Quit ${APP_TITLE}`, accelerator: 'Command+Q', click: () => intents.quit() },
    ],
    tooltip: [`${APP_TITLE}: ${statusLine}`, ...notes.parts].join(', '),
    icon: notes.attention ? 'attention' : icon,
  };
}

/**
 * The Linked menu's tooltip parts after its status, in order (the active attention sources, a recommended rebuild, the
 * pause), and whether it needs attention: a source active or a rebuild recommended (F007); never the pause.
 */
function linkedNotes({ cloudCopy, sendsPaused, status }: MenuSections): { parts: string[]; attention: boolean } {
  const sources = attentionPhrases(status);
  const prompted = cloudCopy?.rebuildRecommended === true;
  const parts = [...sources, ...(prompted ? [REBUILD_NOTE] : []), ...(sendsPaused === true ? [PAUSED_NOTE] : [])];
  return { parts, attention: prompted || sources.length > 0 };
}

/**
 * The menu's sections from the core, as main.ts builds them for each menu (and the tests read): the cloud copy with its
 * schedule, whether every send is paused, and (F023) the status section while linked, its date read against `nowMs` in
 * this locale and time zone (the system's when omitted).
 */
export function menuSectionsFor(core: MenuCore, clock: MenuClock): MenuSections {
  const cloudCopy = core.cloudCopy && { ...core.cloudCopy, schedule: core.rebuildSchedule?.choice };
  const view = statusView(core);
  return { cloudCopy, sendsPaused: core.sendPause.paused, status: view && { ...view, ...clock } };
}

/** The alert that confirms rebuilding the cloud copy (F007 overview "Rebuild alert"); Cancel is its default button. */
export function rebuildAlert(): ConfirmAlert {
  return {
    type: 'warning',
    message: 'Rebuild the cloud copy?',
    detail:
      'Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed.',
    buttons: REBUILD_BUTTONS,
    defaultId: 0,
    cancelId: 0,
  };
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

function disabledLine(label: string): MenuItemConstructorOptions {
  return { label, enabled: false };
}

/**
 * Short month and day (with the year when it isn't this year), and the short time, in the clock's locale and time zone;
 * used by (F023) the status section.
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
