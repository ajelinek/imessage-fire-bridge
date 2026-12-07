// The menu-bar menu for each app status, plus the reset confirmation alert.
// Pure, so each state is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import { compareApiVersions } from '../../function/src/api-contract.js';
import type { AppStatus } from './app-status.js';
import type { BridgeApp } from './app.js';
import { HEALTH_CHECK_PANEL_ID } from './health-check-panel.js';
import type { CloudCopyView } from './history-state.js';
import { attentionPhrases, statusItems, type StatusSection } from './status-menu.js';
import { statusView, type StatusCore } from './status-view.js';

/** Outline while signed out or signing in, solid once linked, solid with a dot badge when the app needs attention. */
export type MenuIcon = 'outline' | 'solid' | 'attention';
export type MenuView = { items: MenuItemConstructorOptions[]; tooltip: string; icon: MenuIcon };
export type MenuIntents = {
  quit(): void;
  signIn(): void;
  reopenSignIn(): void;
  unlockKeychain(): void;
  resetCloudCopy(): void;
  openCaptioning(): void;
  /** Opens the tray popover, on the panel with this id when given. */
  openPopover(panelId?: string): void;
  setSendsPaused(paused: boolean): void;
};
/** As Electron's dialog.showMessageBox takes it; answers with the index of the button chosen. */
export type ConfirmAlert = { type: 'warning'; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number };
/** Menu sections beyond the status; an absent one is not shown. sendsPaused undefined means not known. */
export type MenuSections = { cloudCopy?: CloudCopyView; sendsPaused?: boolean; status?: StatusSection | undefined };
/** Locale and time zone default to the system's; tests pin them. */
export type MenuClock = { nowMs: number; locale?: string; timeZone?: string };
export type MenuCore = Pick<BridgeApp, 'cloudCopy'> & StatusCore;
type MenuDates = { date(epochMs: number): string; time(epochMs: number): string };

/**
 * Each icon's @1x file in assets/; Electron loads the @2x beside it. The Template suffix makes it a template image
 * (black plus alpha, tinted by the system).
 */
export const MENU_ICON_FILES: Readonly<Record<MenuIcon, string>> = {
  outline: 'envelopeOutlineTemplate.png',
  solid: 'envelopeSolidTemplate.png',
  attention: 'envelopeAttentionTemplate.png',
};

type FixedCopyState = Exclude<AppStatus['state'], 'linked' | 'apiMismatch'>;
type ActionIntent = Exclude<keyof MenuIntents, 'quit' | 'resetCloudCopy' | 'openCaptioning' | 'openPopover' | 'setSendsPaused'>;
/** A state's menu copy and icon; a state without an action offers only Quit. */
type MenuCopy = { statusLine: string; detailLine: string; icon: MenuIcon; action?: { label: string; intent: ActionIntent } };

const APP_TITLE = 'iMessage Fire Bridge';
const POPOVER_LABEL = 'Open Bridge Panel…';
const HEALTH_CHECK_LABEL = 'Run Health Check…';
const PAUSE_LABEL = 'Pause All Sends';
// Linked tooltip parts.
const RESET_NOTE = 'reset recommended';
const PAUSED_NOTE = 'sending paused';
// Fixed copy for every state except Linked and an API mismatch, whose lines are built from the status.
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
// Cancel is both the default (Return) and the cancel button (Escape), so only an explicit click resets.
const RESET_BUTTONS = ['Cancel', 'Reset'];
export const RESET_CHOSEN = RESET_BUTTONS.indexOf('Reset');
const RESET_PROMPT = 'Cloud copy may be out of date. Reset recommended.';
// A sign-in the bridge ended (revoked, or expired) keeps Signed out's status line, icon and action, with this detail.
const BRIDGE_ENDED_DETAIL_LINE = 'The bridge ended this sign-in.';

/** Status and detail lines, the state's action, its extra items (Linked has the most), then Quit. */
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
        : [healthCheckItem(intents)]),
      { type: 'separator' },
      // Quit exits 0, so the LaunchAgent's KeepAlive leaves the app quit until the next login.
      { label: `Quit ${APP_TITLE}`, accelerator: 'Command+Q', click: () => intents.quit() },
    ],
    tooltip: [`${APP_TITLE}: ${statusLine}`, ...notes.parts].join(', '),
    icon: notes.attention ? 'attention' : icon,
  };
}

/** Linked tooltip parts after the status, and whether it needs attention (a pause alone never does). */
function linkedNotes({ cloudCopy, sendsPaused, status }: MenuSections): { parts: string[]; attention: boolean } {
  const sources = attentionPhrases(status);
  const prompted = cloudCopy?.resetRecommended === true;
  const parts = [...sources, ...(prompted ? [RESET_NOTE] : []), ...(sendsPaused === true ? [PAUSED_NOTE] : [])];
  return { parts, attention: prompted || sources.length > 0 };
}

/** The Linked cloud-copy section; none until its state is known. Reset is disabled only while a wipe runs. */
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

export function menuSectionsFor(core: MenuCore, clock: MenuClock): MenuSections {
  const view = statusView(core);
  return { cloudCopy: core.cloudCopy, sendsPaused: core.sendPause.paused, status: view && { ...view, ...clock } };
}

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

function describe(
  status: AppStatus,
  intents: MenuIntents,
): { statusLine: string; detailLine: string; icon: MenuIcon; actions: MenuItemConstructorOptions[] } {
  const { statusLine, detailLine, icon, action } = menuCopy(status);
  const actions = action ? [{ label: action.label, click: () => intents[action.intent]() }] : [];
  return { statusLine, detailLine, icon, actions };
}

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

/** Only opens the Health Check panel; it runs nothing. */
function healthCheckItem(intents: MenuIntents): MenuItemConstructorOptions {
  return { label: HEALTH_CHECK_LABEL, click: () => intents.openPopover(HEALTH_CHECK_PANEL_ID) };
}

function pauseItem(paused: boolean, intents: MenuIntents): MenuItemConstructorOptions {
  return { label: PAUSE_LABEL, type: 'checkbox', checked: paused, click: () => intents.setSendsPaused(!paused) };
}

function disabledLine(label: string): MenuItemConstructorOptions {
  return { label, enabled: false };
}

/** Short month and day (with the year when not this year) and short time, in the clock's locale and zone. */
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
