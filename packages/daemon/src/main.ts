// Electron composition root (adapted from the spike echo app's main process): a menu-bar Tray whose menu
// follows the core's status. No window, preload or renderer in F003; the Dock icon is hidden by LSUIElement
// at packaging (TSM005), and the spike's window-all-closed quit handler is gone.
import { app, Menu, nativeImage, shell, Tray } from 'electron';
import { BridgeApp, type AppStatus } from './app.js';
import { bridgeTarget, type BuildTarget } from './bridge.js';
import { consoleLogger } from './logger.js';
import { menuFor, type MenuIntents } from './menu.js';

// Fixed per build: the TSM005 build sets it; a plain launch is the emulator build.
const BUILD_TARGET: BuildTarget = process.env['BRIDGE_TARGET'] === 'prod' ? 'prod' : 'emulator';

let tray: Tray | undefined;

void app.whenReady().then(start);

async function start(): Promise<void> {
  const core = new BridgeApp({
    bridge: bridgeTarget(BUILD_TARGET),
    keychain: {},
    openBrowser: (url) => shell.openExternal(url.href),
    logger: consoleLogger,
    exit: (code) => app.exit(code),
  });
  const intents: MenuIntents = {
    quit: () => void core.quit().catch(logFailure('quit')),
    reopenSignIn: () => void core.reopenSignIn().catch(logFailure('reopening sign-in')),
  };
  core.onStatus((status) => showStatus(status, intents));
  await core.start().catch(logFailure('start'));
}

// The Tray appears with the first status: a restart from the Keychain publishes none until Linked.
function showStatus(status: AppStatus, intents: MenuIntents): void {
  const view = menuFor(status, intents);
  // Placeholder icon until the template icons (*Template.png) ship with packaging (TSM005).
  tray ??= new Tray(nativeImage.createEmpty());
  tray.setContextMenu(Menu.buildFromTemplate(view.items));
  tray.setToolTip(view.tooltip);
}

function logFailure(action: string): (error: unknown) => void {
  return (error) => consoleLogger.error(`${action} failed: ${error instanceof Error ? error.message : String(error)}`);
}
