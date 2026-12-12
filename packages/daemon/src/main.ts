// Electron composition root: the menu-bar Tray, the Captioning window, and the tray popover with its panels.
// Every window is hardened the same way (see hardenedWindow). The Dock icon is hidden by LSUIElement, set at packaging.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  powerMonitor,
  powerSaveBlocker,
  screen,
  shell,
  systemPreferences,
  Tray,
  type BrowserWindowConstructorOptions,
  type NativeImage,
} from 'electron';
import { BridgeApp } from './app.js';
import { BRIDGE_CONFIG_FILE, bridgeTarget, parseBridgeConfig, type BridgeTarget } from './bridge.js';
import { CaptioningWindow, type CaptioningWindowView } from './captioning-window.js';
import { connectedAppsPanel } from './connected-apps-panel.js';
import { KeepAwake } from './keep-awake.js';
import { healthCheckPanel } from './health-check-panel.js';
import { HealthCheck } from './health-check.js';
import { consoleLogger, failureLine, fileLogger } from './logger.js';
import { MENU_ICON_FILES, menuFor, menuSectionsFor, type ConfirmAlert, type MenuIcon, type MenuIntents } from './menu.js';
import { pendingSendsPanel } from './pending-sends-panel.js';
import { permissionsPanel } from './permissions-panel.js';
import { POPOVER_HIDE_CHANNEL, PopoverWindow, type PopoverWindowView } from './popover-window.js';
import { sendHistoryPanel } from './send-history-panel.js';
import { settingsPanel } from './settings-panel.js';
import { runSingleInstance } from './single-instance.js';
import { onStatusViewChange } from './status-view.js';
import { trustedPeoplePanel } from './trusted-people-panel.js';

let tray: Tray | undefined;
// The packaged app's lines also go to ~/Library/Logs/iMessage Fire Bridge/bridge.log, since the LaunchAgent discards
// stdout; an unpackaged (emulator) launch logs to the console only.
const logger = app.isPackaged ? fileLogger(join(app.getPath('logs'), 'bridge.log')) : consoleLogger;
// Failures nothing awaited, and crashes (observed only: Electron's own handling still runs).
process.on('unhandledRejection', (reason) => logger.error(failureLine('an unawaited task', reason)));
process.on('uncaughtExceptionMonitor', (error) => logger.error(failureLine('the app (uncaught)', error)));
// The Captioning window's size, and the popover's, in points, and how far below the tray icon the popover sits.
const CAPTIONING_WINDOW_SIZE = { width: 440, height: 380 };
const POPOVER_SIZE = { width: 520, height: 580 };
const POPOVER_GAP = 4;
// What each window's page may use, and nothing else.
type WindowPage = { preload: string; page: string; title: string };
type HardenedWindow = { window: BrowserWindow; bringToFront: () => void; view: Omit<PopoverWindowView, 'show'> };

// The app lives in the menu bar: closing any of its windows leaves it running and syncing.
app.on('window-all-closed', () => {});
// One copy per Mac: a second launch quits before it reads the Keychain or the outbox, and this copy shows its menu.
runSingleInstance(
  {
    requestLock: () => app.requestSingleInstanceLock(),
    onSecondInstance: (listener) => void app.on('second-instance', listener),
    quit: () => app.quit(),
  },
  { start: () => void app.whenReady().then(start), showRunning: () => tray?.popUpContextMenu() },
);

async function start(): Promise<void> {
  const core = bridgeCore();
  const captioning = new CaptioningWindow({ setting: () => core.captioning, createWindow: captioningWindow, ipc: ipcMain });
  // Off until the Settings panel turns it on, as the bridge's setting says.
  const blocker = { start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id: number) => powerSaveBlocker.stop(id) };
  const keepAwake = new KeepAwake({ core, blocker, logger });
  // The popover's panels, in display order.
  const popover = new PopoverWindow({
    createWindow: popoverWindow,
    ipc: ipcMain,
    panels: [
      pendingSendsPanel(core),
      sendHistoryPanel(core),
      trustedPeoplePanel(core),
      connectedAppsPanel(core),
      settingsPanel(core, keepAwake),
      permissionsPanel(core.permissions, (url) => shell.openExternal(url)),
      healthCheckPanel(new HealthCheck(core)),
    ],
  });
  const intents: MenuIntents = {
    quit: () => void core.quit().catch(logFailure('quit')),
    signIn: () => void core.signIn().catch(logFailure('sign in')),
    reopenSignIn: () => void core.reopenSignIn().catch(logFailure('reopening sign-in')),
    unlockKeychain: () => void core.unlockKeychain().catch(logFailure('unlocking the keychain')),
    resetCloudCopy: () => void core.resetCloudCopy().catch(logFailure('resetting the cloud copy')),
    openCaptioning: () => captioning.open(),
    openPopover: (panelId) => popover.open(panelId),
    // The menu is shown again either way, so the checkbox always shows the state the core holds.
    setSendsPaused: (paused) =>
      void core.sendPause
        .set(paused)
        .catch(logFailure(paused ? 'pausing sends' : 'resuming sends'))
        .finally(show),
  };
  const show = () => showMenu(core, intents);
  onStatusViewChange(core, show);
  core.onCloudCopy(show);
  // A launch never opens the browser: with no session stored it shows "Signed out" and waits for "Sign In…".
  await core.launch().catch(logFailure('start'));
}

function bridgeCore(): BridgeApp {
  return new BridgeApp({
    bridge: fixedBridge(),
    keychain: {},
    openBrowser: (url) => shell.openExternal(url.href),
    logger,
    exit: (code) => app.exit(code),
    isOnline: () => net.isOnline(),
    confirm,
    messageSync: {
      messagesDir: join(homedir(), 'Library', 'Messages'),
      contactsDir: join(homedir(), 'Library', 'Application Support', 'AddressBook'),
      userDataDir: app.getPath('userData'),
      power: powerMonitor,
    },
    // The owner's time zone on the bridge follows the Mac's.
    ownerTimezone: {},
    // Accessibility is asked without a prompt; Full Disk Access and Automation are probed in the core.
    permissions: { accessibility: () => systemPreferences.isTrustedAccessibilityClient(false) },
  });
}

// Fixed per build: the packaged app reads the bridge its build wrote (scripts/build-app.mjs); an unpackaged
// launch (`electron .`) is the emulator build.
function fixedBridge(): BridgeTarget {
  if (!app.isPackaged) return bridgeTarget('emulator');
  return parseBridgeConfig(readFileSync(join(app.getAppPath(), BRIDGE_CONFIG_FILE), 'utf8'));
}

// The Tray appears with the first status: a launch publishes Signed out at once when no session is stored, and a
// restart from the Keychain publishes none until it links or fails. The
// menu is rebuilt on every status or cloud-copy change, its dates in the system's locale and time zone.
function showMenu(core: BridgeApp, intents: MenuIntents): void {
  if (core.status === undefined) return;
  const view = menuFor(core.status, intents, menuSectionsFor(core, { nowMs: Date.now() }));
  const image = iconImage(view.icon);
  if (tray) tray.setImage(image);
  else tray = new Tray(image);
  tray.setContextMenu(Menu.buildFromTemplate(view.items));
  tray.setToolTip(view.tooltip);
}

// The app has no window, so the alert is brought to the front first, to take keyboard focus (Return, Escape).
async function confirm(alert: ConfirmAlert): Promise<number> {
  app.focus({ steal: true });
  return (await dialog.showMessageBox(alert)).response;
}

function captioningWindow(): CaptioningWindowView {
  const { bringToFront, view } = hardenedWindow(
    { ...CAPTIONING_WINDOW_SIZE, title: 'Attachment Captioning', center: true },
    { preload: 'captioning-preload.cjs', page: 'captioning.html', title: 'the Captioning window' },
  );
  return { ...view, focus: bringToFront };
}

// The tray popover: frameless, under the tray icon, hidden when it loses focus or its page asks (Escape).
function popoverWindow(): PopoverWindowView {
  const { window, bringToFront, view } = hardenedWindow(
    { ...POPOVER_SIZE, ...popoverPosition(), title: 'iMessage Fire Bridge', frame: false, roundedCorners: true, skipTaskbar: true },
    { preload: 'popover-preload.cjs', page: 'popover.html', title: 'the popover' },
  );
  window.on('blur', () => window.hide());
  window.webContents.ipc.on(POPOVER_HIDE_CHANNEL, () => window.hide());
  return {
    ...view,
    show: () => {
      const { x, y } = popoverPosition();
      window.setPosition(x, y);
      bringToFront();
    },
  };
}

// Security: the page runs sandboxed with context isolation and no Node, sees only its preload's functions, and can
// never navigate away or open another window.
function hardenedWindow(options: BrowserWindowConstructorOptions, { preload, page, title }: WindowPage): HardenedWindow {
  const window = new BrowserWindow({
    ...options,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    webPreferences: { preload: join(import.meta.dirname, preload), contextIsolation: true, nodeIntegration: false, sandbox: true },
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
  void window.loadFile(join(app.getAppPath(), 'renderer', page)).catch(logFailure(`opening ${title}`));
  const view = {
    send: (channel: string, snapshot: unknown) => webContents.send(channel, snapshot),
    isFrom: (sender: unknown) => sender === webContents,
    onReady: (listener: () => void) => void webContents.on('did-finish-load', listener),
    onClosed: (listener: () => void) => void window.on('closed', listener),
  };
  return { window, bringToFront, view };
}

// Centered under the tray icon, kept within the work area of the icon's display.
function popoverPosition(): { x: number; y: number } {
  const icon = tray?.getBounds() ?? { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
  const area = screen.getDisplayNearestPoint(icon).workArea;
  const x = Math.round(icon.x + icon.width / 2 - POPOVER_SIZE.width / 2);
  const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
  return { x: clamp(x, area.x, area.x + area.width - POPOVER_SIZE.width), y: clamp(icon.y + icon.height + POPOVER_GAP, area.y, area.y + area.height - POPOVER_SIZE.height) };
}

// The icons ship in the package's assets folder, Electron's app path both unpackaged and inside the .app.
function iconImage(icon: MenuIcon): NativeImage {
  return nativeImage.createFromPath(join(app.getAppPath(), 'assets', MENU_ICON_FILES[icon]));
}

function logFailure(action: string): (error: unknown) => void {
  return (error) => logger.error(failureLine(action, error));
}
