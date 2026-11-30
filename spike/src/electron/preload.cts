// Echo app preload. CommonJS (.cts) because sandboxed preloads cannot be ES modules.
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

contextBridge.exposeInMainWorld('echo', {
  onOutbox: (callback: (rows: unknown[]) => void) => ipcRenderer.on('outbox', (_event, rows: unknown[]) => callback(rows)),
  onStatus: (callback: (status: unknown) => void) => ipcRenderer.on('status', (_event, status: unknown) => callback(status)),
});
