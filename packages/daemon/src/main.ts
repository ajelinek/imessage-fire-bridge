// Electron composition root (adapted from the spike echo app's main process): a menu-bar Tray whose menu follows the
// core's status, its cloud-copy view (outside Linked only an unfinished rebuild) and, while linked, its connected-apps
// view and the rebuild schedule chosen. F008 adds the app's one window, the Captioning window (captioning-window.ts
// holds its controller): small, not resizable, centered and brought to the front, its page (renderer/captioning.html)
// in a sandbox with context isolation and no Node, given only its preload's two functions, kept from navigating or
// opening other windows; closing it never quits the app or stops sync. The Dock icon is hidden by LSUIElement, set
// when scripts/build-app.mjs packages the app.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, shell, Tray, type NativeImage } from 'electron';
import { BridgeApp } from './app.js';
import { BRIDGE_CONFIG_FILE, bridgeTarget, parseBridgeConfig, type BridgeTarget } from './bridge.js';
import { CaptioningWindow, type CaptioningWindowView } from './captioning-window.js';
import { consoleLogger, failureLine } from './logger.js';
import { MENU_ICON_FILES, menuFor, type ConfirmAlert, type MenuIcon, type MenuIntents } from './menu.js';

let tray: Tray | undefined;
// The Captioning window's size, in points.
const CAPTIONING_WINDOW_SIZE = { width: 440, height: 380 };

// The app lives in the menu bar: closing its only window (Captioning) leaves it running and syncing (D10).
app.on('window-all-closed', () => {});
void app.whenReady().then(start);

async function start(): Promise<void> {
  const core = new BridgeApp({
    bridge: fixedBridge(),
    keychain: {},
    openBrowser: (url) => shell.openExternal(url.href),
    logger: consoleLogger,
    exit: (code) => app.exit(code),
    isOnline: () => net.isOnline(),
    confirm,
    messageSync: {
      messagesDir: join(homedir(), 'Library', 'Messages'),
      contactsDir: join(homedir(), 'Library', 'Application Support', 'AddressBook'),
      userDataDir: app.getPath('userData'),
      power: powerMonitor,
    },
    // F016: the owner's time zone on the bridge follows the Mac's.
    ownerTimezone: {},
  });
  const captioning = new CaptioningWindow({ setting: () => core.captioning, createWindow: captioningWindow, ipc: ipcMain });
  const intents: MenuIntents = {
    quit: () => void core.quit().catch(logFailure('quit')),
    signIn: () => void core.signIn().catch(logFailure('sign in')),
    reopenSignIn: () => void core.reopenSignIn().catch(logFailure('reopening sign-in')),
    unlockKeychain: () => void core.unlockKeychain().catch(logFailure('unlocking the keychain')),
    revoke: (connected) => void core.revoke(connected).catch(logFailure('revoking a connected app')),
    rebuild: () => void core.rebuild().catch(logFailure('rebuilding the cloud copy')),
    // F007: saved at once, with no alert, and the menu shows the new choice.
    setRebuildSchedule: (schedule) => {
      core.rebuildSchedule?.choose(schedule);
      show();
    },
    openCaptioning: () => captioning.open(),
  };
  const show = () => showMenu(core, intents);
  core.onStatus(show);
  core.onConnectedApps(show);
  core.onCloudCopy(show);
  await core.start().catch(logFailure('start'));
}

// Fixed per build: the packaged app reads the bridge its build wrote (scripts/build-app.mjs); an unpackaged
// launch (`electron .`) is the emulator build.
function fixedBridge(): BridgeTarget {
  if (!app.isPackaged) return bridgeTarget('emulator');
  return parseBridgeConfig(readFileSync(join(app.getAppPath(), BRIDGE_CONFIG_FILE), 'utf8'));
}

// The Tray appears with the first status: a restart from the Keychain publishes none until it links or fails. The
// menu is rebuilt on every status, cloud-copy or connected-apps change, its dates in the system's locale and time zone,
// and each time it opens asks the core to refetch the connected apps (which the core skips within a minute of the last
// fetch).
function showMenu(core: BridgeApp, intents: MenuIntents): void {
  if (core.status === undefined) return;
  const connectedApps = { view: core.connectedApps, revoking: core.revoking, nowMs: Date.now() };
  const cloudCopy = core.cloudCopy && { ...core.cloudCopy, schedule: core.rebuildSchedule?.choice };
  const view = menuFor(core.status, intents, connectedApps, cloudCopy);
  const image = iconImage(view.icon);
  if (tray) tray.setImage(image);
  else tray = new Tray(image);
  const menu = Menu.buildFromTemplate(view.items);
  menu.on('menu-will-show', () => core.refreshConnectedApps());
  tray.setContextMenu(menu);
  tray.setToolTip(view.tooltip);
}

// The app has no window, so the alert is brought to the front first, to take keyboard focus (Return, Escape).
async function confirm(alert: ConfirmAlert): Promise<number> {
  app.focus({ steal: true });
  return (await dialog.showMessageBox(alert)).response;
}

// The Captioning window, as its controller uses it: shown centered and focused once its page is ready to show, its
// page sandboxed with only its preload, never navigating away or opening another window.
function captioningWindow(): CaptioningWindowView {
  const window = new BrowserWindow({
    ...CAPTIONING_WINDOW_SIZE,
    title: 'Attachment Captioning',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    center: true,
    show: false,
    webPreferences: { preload: join(import.meta.dirname, 'captioning-preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const { webContents } = window;
  webContents.on('will-navigate', (event) => event.preventDefault());
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const bringToFront = (): void => {
    app.focus({ steal: true });
    window.show();
    window.focus();
  };
  window.once('ready-to-show', bringToFront);
  void window.loadFile(join(app.getAppPath(), 'renderer', 'captioning.html')).catch(logFailure('opening the Captioning window'));
  return {
    send: (channel, snapshot) => webContents.send(channel, snapshot),
    focus: bringToFront,
    isFrom: (sender) => sender === webContents,
    onReady: (listener) => webContents.on('did-finish-load', listener),
    onClosed: (listener) => window.on('closed', listener),
  };
}

// The icons ship in the package's assets folder, Electron's app path both unpackaged and inside the .app.
function iconImage(icon: MenuIcon): NativeImage {
  return nativeImage.createFromPath(join(app.getAppPath(), 'assets', MENU_ICON_FILES[icon]));
}

function logFailure(action: string): (error: unknown) => void {
  return (error) => consoleLogger.error(failureLine(action, error));
}
