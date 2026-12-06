// Electron composition root (adapted from the spike echo app's main process): a menu-bar Tray whose menu follows the
// core's status, its cloud-copy view (outside Linked only an unfinished rebuild) and, while linked, its connected-apps
// view and the rebuild schedule chosen. F008 adds the app's one window, the Captioning window (captioning-window.ts
// holds its controller): small, not resizable, centered and brought to the front, its page (renderer/captioning.html)
// in a sandbox with context isolation and no Node, given only its preload's two functions, kept from navigating or
// opening other windows; closing it never quits the app or stops sync. F017 adds the tray popover (popover-window.ts
// holds its controller, each panel its own module): a frameless panel under the tray icon, hidden when it loses focus or
// its page asks (Escape), shown again by the Linked menu's "Open Bridge Panel…". Both windows share one hardening: a
// sandboxed page with context isolation and no Node, given only its preload's functions, kept from navigating or opening
// other windows. A later panel adds one entry to the popover's panels below. F021 adds the Send History panel. F025 adds
// the Settings panel and keep-awake (keep-awake.ts), which holds Electron's powerSaveBlocker while the owner's setting is
// on and sends are pending. F019: the Linked menu's "Pause All Sends" sets the core's send pause, and the menu follows
// every change of it. F023: the menu also follows every change of the status (status-view.ts: outbox, pause, sync health,
// failed sends), its sections built by menu.ts's menuSectionsFor; the popover gains the Status panel, and opens on the
// panel the menu names. F024: the core checks what macOS allows it (Accessibility through systemPreferences, never
// prompting; the packaged app's build id, to tell a rebuild), and the popover gains the Permissions panel, which opens
// System Settings' panes through shell.openExternal. F027: the popover gains the Health Check panel, on the core's
// end-to-end health check (health-check.ts), which runs only when the owner asks there; every state's menu opens it.
// The Dock icon is hidden by LSUIElement, set when scripts/build-app.mjs packages the app.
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
import { BRIDGE_CONFIG_FILE, BUILD_INFO_FILE, bridgeTarget, parseBridgeConfig, parseBuildId, type BridgeTarget } from './bridge.js';
import { CaptioningWindow, type CaptioningWindowView } from './captioning-window.js';
import { KeepAwake } from './keep-awake.js';
import { healthCheckPanel } from './health-check-panel.js';
import { HealthCheck } from './health-check.js';
import { consoleLogger, failureLine } from './logger.js';
import { MENU_ICON_FILES, menuFor, menuSectionsFor, type ConfirmAlert, type MenuIcon, type MenuIntents } from './menu.js';
import { pendingSendsPanel } from './pending-sends-panel.js';
import { permissionsPanel } from './permissions-panel.js';
import { POPOVER_HIDE_CHANNEL, PopoverWindow, type PopoverWindowView } from './popover-window.js';
import { sendHistoryPanel } from './send-history-panel.js';
import { settingsPanel } from './settings-panel.js';
import { statusPanel } from './status-panel.js';
import { onStatusViewChange } from './status-view.js';
import { trustedPeoplePanel } from './trusted-people-panel.js';

let tray: Tray | undefined;
// The Captioning window's size, and the popover's, in points, and how far below the tray icon the popover sits.
const CAPTIONING_WINDOW_SIZE = { width: 440, height: 380 };
const POPOVER_SIZE = { width: 520, height: 580 };
const POPOVER_GAP = 4;
// What each window's page may use, and nothing else.
type WindowPage = { preload: string; page: string; title: string };
type HardenedWindow = { window: BrowserWindow; bringToFront: () => void; view: Omit<PopoverWindowView, 'show'> };

// The app lives in the menu bar: closing any of its windows (Captioning, the tray popover) leaves it running and syncing (D10).
app.on('window-all-closed', () => {});
void app.whenReady().then(start);

async function start(): Promise<void> {
  const core = bridgeCore();
  const captioning = new CaptioningWindow({ setting: () => core.captioning, createWindow: captioningWindow, ipc: ipcMain });
  // F025: keep-awake, which the Settings panel turns on or off as the bridge's setting says (off until then).
  const blocker = { start: () => powerSaveBlocker.start('prevent-app-suspension'), stop: (id: number) => powerSaveBlocker.stop(id) };
  const keepAwake = new KeepAwake({ core, blocker, logger: consoleLogger });
  // The popover's panels, in order: one entry per panel (F017, F021, F018, F025, F023, F024, F027).
  const popover = new PopoverWindow({
    createWindow: popoverWindow,
    ipc: ipcMain,
    panels: [
      pendingSendsPanel(core),
      sendHistoryPanel(core),
      trustedPeoplePanel(core),
      settingsPanel(core, keepAwake),
      statusPanel(core),
      permissionsPanel(core.permissions, (url) => shell.openExternal(url)),
      healthCheckPanel(new HealthCheck(core)),
    ],
  });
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
    openPopover: (panelId) => popover.open(panelId),
    // F019: the menu is shown again either way, so the checkbox always shows the state the core holds.
    setSendsPaused: (paused) =>
      void core.sendPause
        .set(paused)
        .catch(logFailure(paused ? 'pausing sends' : 'resuming sends'))
        .finally(show),
  };
  const show = () => showMenu(core, intents);
  // F023: the status, the pause (F019) and every other part of the menu-bar status.
  onStatusViewChange(core, show);
  core.onConnectedApps(show);
  core.onCloudCopy(show);
  await core.start().catch(logFailure('start'));
}

// The app's core on this Mac: its Messages and Contacts, its data folder, the system's power events, and (F024) what
// macOS allows it.
function bridgeCore(): BridgeApp {
  return new BridgeApp({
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
    // F024: Accessibility is asked without a prompt; Full Disk Access and Automation are probed in the core.
    permissions: { accessibility: () => systemPreferences.isTrustedAccessibilityClient(false), buildId: packagedBuildId() },
  });
}

// Fixed per build: the packaged app reads the bridge its build wrote (scripts/build-app.mjs); an unpackaged
// launch (`electron .`) is the emulator build.
function fixedBridge(): BridgeTarget {
  if (!app.isPackaged) return bridgeTarget('emulator');
  return parseBridgeConfig(readFileSync(join(app.getAppPath(), BRIDGE_CONFIG_FILE), 'utf8'));
}

// F024: the packaged app's build id (scripts/build-app.mjs); none unpackaged (the emulator build) or when unreadable,
// so the permissions check never says the app was rebuilt.
function packagedBuildId(): string | undefined {
  if (!app.isPackaged) return undefined;
  try {
    return parseBuildId(readFileSync(join(app.getAppPath(), BUILD_INFO_FILE), 'utf8'));
  } catch {
    return undefined;
  }
}

// The Tray appears with the first status: a restart from the Keychain publishes none until it links or fails. The
// menu is rebuilt on every status, cloud-copy or connected-apps change, its dates in the system's locale and time zone,
// and each time it opens asks the core to refetch the connected apps (which the core skips within a minute of the last
// fetch).
function showMenu(core: BridgeApp, intents: MenuIntents): void {
  if (core.status === undefined) return;
  const view = menuFor(core.status, intents, menuSectionsFor(core, { nowMs: Date.now() }));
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

// The Captioning window, as its controller uses it: small, centered, and focused once its page is ready to show.
function captioningWindow(): CaptioningWindowView {
  const { bringToFront, view } = hardenedWindow(
    { ...CAPTIONING_WINDOW_SIZE, title: 'Attachment Captioning', center: true },
    { preload: 'captioning-preload.cjs', page: 'captioning.html', title: 'the Captioning window' },
  );
  return { ...view, focus: bringToFront };
}

// The tray popover (F017), as its controller uses it: frameless, under the tray icon, shown and focused once its page
// is ready to show, hidden when it loses focus or its page asks (Escape); shown again under the icon.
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

// A window whose page (renderer/<page>) runs in a sandbox with context isolation and no Node, given only its preload's
// functions, never navigating away or opening another window, brought to the front once ready to show; and the view of
// it a controller uses.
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

// Where the popover goes: centered under the tray icon, kept within the work area of the icon's display.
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
  return (error) => consoleLogger.error(failureLine(action, error));
}
