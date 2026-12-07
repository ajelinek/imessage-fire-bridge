// The Captioning window's preload: CommonJS because a sandboxed preload cannot be an ES module. It exposes only two
// functions to the page: one receives the saved choice, one sends a save. The sandbox allows no app imports, so the
// channels are named again here, matching captioning-window.ts.
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

type Choice = { captioner: string; customCommand: string };
type SaveAnswer = { saved: boolean; message: string };

const SNAPSHOT_CHANNEL = 'captioning:snapshot';
const SAVE_CHANNEL = 'captioning:save';

contextBridge.exposeInMainWorld('captioning', {
  onSnapshot: (callback: (snapshot: Choice) => void): void => {
    ipcRenderer.on(SNAPSHOT_CHANNEL, (_event, snapshot: Choice) => callback(snapshot));
  },
  // Only the two fields, as strings, leave the page; main checks them again.
  save: ({ captioner, customCommand }: Choice): Promise<SaveAnswer> => ipcRenderer.invoke(SAVE_CHANNEL, { captioner: String(captioner), customCommand: String(customCommand) }),
});
