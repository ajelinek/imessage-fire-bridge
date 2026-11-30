// Electron composition root (adapted from the spike echo app's main process): a menu-bar Tray whose menu
// follows the core's status. No window, preload or renderer in F003; the Dock icon is hidden by LSUIElement
// at packaging (TSM005), and the spike's window-all-closed quit handler is gone.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, Menu, nativeImage, shell, Tray, type NativeImage } from 'electron';
import { BridgeApp, type AppStatus } from './app.js';
import { BRIDGE_CONFIG_FILE, bridgeTarget, parseBridgeConfig, type BridgeTarget } from './bridge.js';
import { consoleLogger } from './logger.js';
import { MENU_ICON_FILES, menuFor, type MenuIcon, type MenuIntents } from './menu.js';

let tray: Tray | undefined;

void app.whenReady().then(start);

async function start(): Promise<void> {
  const core = new BridgeApp({
    bridge: fixedBridge(),
    keychain: {},
    openBrowser: (url) => shell.openExternal(url.href),
    logger: consoleLogger,
    exit: (code) => app.exit(code),
  });
  const intents: MenuIntents = {
    quit: () => void core.quit().catch(logFailure('quit')),
    signIn: () => void core.start().catch(logFailure('sign in')),
    reopenSignIn: () => void core.reopenSignIn().catch(logFailure('reopening sign-in')),
  };
  core.onStatus((status) => showStatus(status, intents));
  await core.start().catch(logFailure('start'));
}

// Fixed per build: the packaged app reads the bridge its build wrote (scripts/build-app.mjs); an unpackaged
// launch (`electron .`) is the emulator build.
function fixedBridge(): BridgeTarget {
  if (!app.isPackaged) return bridgeTarget('emulator');
  return parseBridgeConfig(readFileSync(join(app.getAppPath(), BRIDGE_CONFIG_FILE), 'utf8'));
}

// The Tray appears with the first status: a restart from the Keychain publishes none until Linked.
function showStatus(status: AppStatus, intents: MenuIntents): void {
  const view = menuFor(status, intents);
  const image = iconImage(view.icon);
  if (tray) tray.setImage(image);
  else tray = new Tray(image);
  tray.setContextMenu(Menu.buildFromTemplate(view.items));
  tray.setToolTip(view.tooltip);
}

// The icons ship in the package's assets folder, Electron's app path both unpackaged and inside the .app.
function iconImage(icon: MenuIcon): NativeImage {
  return nativeImage.createFromPath(join(app.getAppPath(), 'assets', MENU_ICON_FILES[icon]));
}

function logFailure(action: string): (error: unknown) => void {
  return (error) => consoleLogger.error(`${action} failed: ${error instanceof Error ? error.message : String(error)}`);
}
