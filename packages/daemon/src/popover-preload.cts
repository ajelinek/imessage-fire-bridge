// The tray popover's preload (F017), CommonJS (.cts) because a sandboxed preload cannot be an ES module, as
// captioning-preload.cts is. From its PANELS table it exposes, per panel, only typed functions to the page (contextBridge,
// with context isolation): window.popover.<panel>.onSnapshot(callback), which gets each snapshot main sends on the
// panel's channel, and one function per intent, which sends the page's input and resolves with main's answer; and the
// shell's window.popover.hide(), which asks main to hide the popover (Escape with no dialog open). No ipcRenderer, no
// channel the page can name, no Node. A sandboxed preload can require no module of the app's, so each panel's channels
// are named again here, as its main-side module names them (a test checks they match). A later panel adds one entry.
// F023: the Status panel's entry, Send History's seen intent, and the shell's window.popover.onSelect(callback), which
// gets the id of the panel main asks the page to select (once, when it opens the popover on a panel). F024: the
// Permissions panel's entry. F027: the Health Check panel's.
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

/** A panel's channels: the one its snapshots come on, and one per intent, by the name the page calls it with. */
type PanelChannels = { snapshot: string; intents: Readonly<Record<string, string>> };

const PANELS: Readonly<Record<string, PanelChannels>> = {
  connectedApps: { snapshot: 'connected-apps:snapshot', intents: { revoke: 'connected-apps:revoke', refresh: 'connected-apps:refresh' } },
  healthCheck: { snapshot: 'health-check:snapshot', intents: { run: 'health-check:run' } },
  pendingSends: { snapshot: 'pending-sends:snapshot', intents: { edit: 'pending-sends:edit', cancel: 'pending-sends:cancel', refresh: 'pending-sends:refresh' } },
  permissions: { snapshot: 'permissions:snapshot', intents: { check: 'permissions:check', openSettings: 'permissions:open-settings' } },
  sendHistory: { snapshot: 'send-history:snapshot', intents: { refresh: 'send-history:refresh', seen: 'send-history:seen' } },
  settings: { snapshot: 'settings:snapshot', intents: { save: 'settings:save', refresh: 'settings:refresh' } },
  status: { snapshot: 'status:snapshot', intents: {} },
  trustedPeople: {
    snapshot: 'trusted-people:snapshot',
    intents: { add: 'trusted-people:add', update: 'trusted-people:update', remove: 'trusted-people:remove', refresh: 'trusted-people:refresh' },
  },
};
// The shell's own channels: hide the popover; and (F023) select a panel, as main asks.
const HIDE_CHANNEL = 'popover:hide';
const SELECT_CHANNEL = 'popover:select';

/** A panel's functions for the page: its snapshots, and its intents, each answered by main. */
function panelApi({ snapshot, intents }: PanelChannels): Record<string, (input: unknown) => unknown> {
  const api: Record<string, (input: unknown) => unknown> = {
    onSnapshot: (callback: unknown): void => {
      if (typeof callback === 'function') ipcRenderer.on(snapshot, (_event, value: unknown) => callback(value));
    },
  };
  for (const [name, channel] of Object.entries(intents)) api[name] = (input: unknown): Promise<unknown> => ipcRenderer.invoke(channel, input);
  return api;
}

contextBridge.exposeInMainWorld('popover', {
  ...Object.fromEntries(Object.entries(PANELS).map(([panel, channels]) => [panel, panelApi(channels)])),
  hide: (): void => ipcRenderer.send(HIDE_CHANNEL),
  onSelect: (callback: unknown): void => {
    if (typeof callback === 'function') ipcRenderer.on(SELECT_CHANNEL, (_event, panelId: unknown) => typeof panelId === 'string' && callback(panelId));
  },
});
