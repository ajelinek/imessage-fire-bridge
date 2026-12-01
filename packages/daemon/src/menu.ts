// The menu-bar menu for each status ("Status Line", F003 overview Key Constraints): a disabled status line, a
// disabled detail line, the state's action item if it has one, then a separator and Quit. Pure, so each state
// is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import { compareApiVersions } from '../../function/src/api-contract.js';
import type { AppStatus } from './app.js';

/**
 * The template icon variant: hollow envelope while signed out or signing in, solid once linked, and solid with a
 * dot badge at top right, set off from the envelope by a clear ring, whenever the app needs attention.
 */
export type MenuIcon = 'outline' | 'solid' | 'attention';
export type MenuView = { items: MenuItemConstructorOptions[]; tooltip: string; icon: MenuIcon };
/** What the menu's actions do; main.ts wires them to Electron. */
export type MenuIntents = { quit(): void; signIn(): void; reopenSignIn(): void; unlockKeychain(): void };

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
type ActionIntent = Exclude<keyof MenuIntents, 'quit'>;
/** A state's menu copy and icon; a state without an action offers only Quit. */
type MenuCopy = { statusLine: string; detailLine: string; icon: MenuIcon; action?: { label: string; intent: ActionIntent } };

const APP_TITLE = 'iMessage Fire Bridge';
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
// A sign-in the bridge ended (revoked, or expired) keeps Signed out's status line, icon and action, with this detail.
const BRIDGE_ENDED_DETAIL_LINE = 'The bridge ended this sign-in.';

export function menuFor(status: AppStatus, intents: MenuIntents): MenuView {
  const { statusLine, detailLine, icon, actions } = describe(status, intents);
  return {
    items: [
      { label: statusLine, enabled: false },
      { label: detailLine, enabled: false },
      ...actions,
      { type: 'separator' },
      // Quit exits 0, so the LaunchAgent's KeepAlive leaves the app quit until the next login.
      { label: `Quit ${APP_TITLE}`, accelerator: 'Command+Q', click: () => intents.quit() },
    ],
    tooltip: `${APP_TITLE}: ${statusLine}`,
    icon,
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
