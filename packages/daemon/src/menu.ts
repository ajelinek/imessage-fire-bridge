// The menu-bar menu for each status ("Status Line", F003 overview Key Constraints): a disabled status line, a
// disabled detail line, the state's action item if it has one, then a separator and Quit. Pure, so each state is tested without Electron.
import type { MenuItemConstructorOptions } from 'electron';
import type { AppStatus } from './app.js';

/** The template icon variant: hollow envelope while not linked, solid once linked. */
export type MenuIcon = 'outline' | 'solid';
export type MenuView = { items: MenuItemConstructorOptions[]; tooltip: string; icon: MenuIcon };
/** What the menu's actions do; main.ts wires them to Electron. */
export type MenuIntents = { quit(): void; reopenSignIn(): void };

const APP_TITLE = 'iMessage Fire Bridge';

export function menuFor(status: AppStatus, intents: MenuIntents): MenuView {
  const { statusLine, detailLine, icon } = describe(status);
  return {
    items: [
      { label: statusLine, enabled: false },
      { label: detailLine, enabled: false },
      ...actionItems(status, intents),
      { type: 'separator' },
      // Quit exits 0, so the LaunchAgent's KeepAlive leaves the app quit until the next login.
      { label: `Quit ${APP_TITLE}`, accelerator: 'Command+Q', click: () => intents.quit() },
    ],
    tooltip: `${APP_TITLE}: ${statusLine}`,
    icon,
  };
}

function describe(status: AppStatus): { statusLine: string; detailLine: string; icon: MenuIcon } {
  if (status.state === 'linked') return { statusLine: 'Linked', detailLine: `Bridge: ${status.host}`, icon: 'solid' };
  return { statusLine: 'Signing in…', detailLine: 'Finish in your browser.', icon: 'outline' };
}

function actionItems(status: AppStatus, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (status.state === 'signingIn') return [{ label: 'Open Sign-In Page Again…', click: () => intents.reopenSignIn() }];
  return [];
}
