// The Captioning window's preload (F008), CommonJS (.cts) because a sandboxed preload cannot be an ES module, as the
// spike's echo app's is. It exposes only two typed functions to the page (contextBridge, with context isolation): one
// that gets each snapshot of the saved choice main sends, and one that sends the owner's Save and resolves with main's
// answer. A sandboxed preload can require no module of the app's, so the channels are named again here, as
// captioning-window.ts names them.
import electron = require('electron');

const { contextBridge, ipcRenderer } = electron;

/** The saved choice main sends, and the choice the page saves: the captioner and the custom command. */
type Choice = { captioner: string; customCommand: string };
/** Main's answer to a save: whether it was saved, and the window's status line. */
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
