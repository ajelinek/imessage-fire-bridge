// The menu-bar menu for each status ("Status Line", F003 overview Key Constraints): a disabled status line, a
// disabled detail line, the state's action item if it has one, then a separator and Quit. Pure, so each state
// is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import type { AppStatus } from './app.js';

/** The template icon variant: hollow envelope while not linked, solid once linked. */
export type MenuIcon = 'outline' | 'solid';
export type MenuView = { items: MenuItemConstructorOptions[]; tooltip: string; icon: MenuIcon };
/** What the menu's actions do; main.ts wires them to Electron. */
export type MenuIntents = { quit(): void; signIn(): void; reopenSignIn(): void };

/**
 * Each icon's @1x file in the package's assets folder; Electron loads the @2x file beside it, and the
 * Template suffix makes it a template image (black plus alpha, tinted by the system).
 */
export const MENU_ICON_FILES: Readonly<Record<MenuIcon, string>> = {
  outline: 'envelopeOutlineTemplate.png',
  solid: 'envelopeSolidTemplate.png',
};

type UnlinkedState = Exclude<AppStatus['state'], 'linked'>;
type ActionIntent = Exclude<keyof MenuIntents, 'quit'>;
type UnlinkedMenu = { statusLine: string; detailLine: string; action: { label: string; intent: ActionIntent } };

const APP_TITLE = 'iMessage Fire Bridge';
// The copy for each state that is not linked (F003 overview's menu copy table); every one shows the outline icon.
const UNLINKED_MENUS: Readonly<Record<UnlinkedState, UnlinkedMenu>> = {
  signedOut: {
    statusLine: 'Signed out',
    detailLine: 'Sign in to link this Mac to the bridge.',
    action: { label: 'Sign In…', intent: 'signIn' },
  },
  signingIn: {
    statusLine: 'Signing in…',
    detailLine: 'Finish in your browser.',
    action: { label: 'Open Sign-In Page Again…', intent: 'reopenSignIn' },
  },
};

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
  if (status.state === 'linked') return { statusLine: 'Linked', detailLine: `Bridge: ${status.host}`, icon: 'solid', actions: [] };
  const { statusLine, detailLine, action } = UNLINKED_MENUS[status.state];
  return { statusLine, detailLine, icon: 'outline', actions: [{ label: action.label, click: () => intents[action.intent]() }] };
}
