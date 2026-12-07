// The tray popover's preload: CommonJS because a sandboxed preload cannot be an ES module. Per panel it exposes only
// onSnapshot and one function per intent, plus hide and onSelect: no ipcRenderer, no channel the page can name, no Node.
// The sandbox allows no app imports, so channels are named again here; a test checks they match the panels'.
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

/** intents maps the name the page calls to its IPC channel. */
type PanelChannels = { snapshot: string; intents: Readonly<Record<string, string>> };

const PANELS: Readonly<Record<string, PanelChannels>> = {
  connectedApps: { snapshot: 'connected-apps:snapshot', intents: { revoke: 'connected-apps:revoke', refresh: 'connected-apps:refresh' } },
  healthCheck: { snapshot: 'health-check:snapshot', intents: { run: 'health-check:run' } },
  pendingSends: { snapshot: 'pending-sends:snapshot', intents: { edit: 'pending-sends:edit', cancel: 'pending-sends:cancel', refresh: 'pending-sends:refresh' } },
  permissions: { snapshot: 'permissions:snapshot', intents: { check: 'permissions:check', openSettings: 'permissions:open-settings' } },
  sendHistory: { snapshot: 'send-history:snapshot', intents: { refresh: 'send-history:refresh', seen: 'send-history:seen' } },
  settings: { snapshot: 'settings:snapshot', intents: { save: 'settings:save', refresh: 'settings:refresh' } },
  trustedPeople: {
    snapshot: 'trusted-people:snapshot',
    intents: { add: 'trusted-people:add', update: 'trusted-people:update', remove: 'trusted-people:remove', refresh: 'trusted-people:refresh' },
  },
};
// The shell's own channels: hide the popover, and select a panel as main asks.
const HIDE_CHANNEL = 'popover:hide';
const SELECT_CHANNEL = 'popover:select';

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
