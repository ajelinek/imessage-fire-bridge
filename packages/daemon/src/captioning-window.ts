// The Captioning window's main-side controller (F008; the app's first window, D05 §1, §3, §6), with no Electron in it:
// main.ts gives it the real BrowserWindow (through createWindow) and ipcMain, tests give it stand-ins. One window at a
// time: choosing "Attachment Captioning…" while it is open focuses it. Once its page has loaded, main replays the saved
// choice to it (the snapshot: the captioner and the custom command), so a reopened window shows what was saved. Its
// Save is checked here, never trusted from the renderer: only the window's own page may save, and the setting checks
// every field (captioning-setting.ts) before it saves at once; the answer is "Saved" or the reason it was not, for the
// window's status line. The channels are named here and, again, in the preload (captioning-preload.cts), which a
// sandbox lets require no module of the app's. Nothing here logs.
import { CAPTIONING_OFF, type CaptioningSetting, type ChoiceRefusal } from './captioning-setting.js';

/** The IPC channels: main sends the snapshot on one, and answers the renderer's save on the other. */
export const CAPTIONING_CHANNELS = { snapshot: 'captioning:snapshot', save: 'captioning:save' } as const;
/** What the window shows: the saved captioner, and the saved custom command ('' for none). */
export type CaptioningSnapshot = { captioner: CaptioningSetting['choice']['captioner']; customCommand: string };
/** The answer to a save: whether it was saved, and the window's status line. */
export type SaveAnswer = { saved: boolean; message: string };
/** The window, as main.ts makes it from a BrowserWindow: sends to its page, focuses it, and tells its page's IPC apart. */
export type CaptioningWindowView = {
  send(channel: string, snapshot: CaptioningSnapshot): void;
  focus(): void;
  /** Whether an IPC message came from this window's page (its webContents). */
  isFrom(sender: unknown): boolean;
  /** Its page finished loading. */
  onReady(listener: () => void): void;
  onClosed(listener: () => void): void;
};
/** ipcMain, as the controller uses it: a handler for an invoked channel. */
export type CaptioningIpc = { handle(channel: string, handler: (event: { sender: unknown }, input: unknown) => unknown): void };
/** The setting the window saves to (none without message sync), how a window is made, and ipcMain. */
export type CaptioningWindowOptions = { setting: () => CaptioningSetting | undefined; createWindow: () => CaptioningWindowView; ipc: CaptioningIpc };

const SAVED: SaveAnswer = { saved: true, message: 'Saved' };
// The status line for a save main refuses: from another sender, with no setting to save to, or not written.
const NOT_SAVED: SaveAnswer = { saved: false, message: 'Couldn’t save. Close this window and try again.' };
const REFUSALS: Readonly<Record<ChoiceRefusal, string>> = {
  unknownCaptioner: 'Choose a captioner.',
  noCommand: 'Enter a command for Custom.',
  commandTooLong: 'The command is too long: at most 4,000 characters.',
  invalidCommand: 'The command can’t contain a null character.',
};

export class CaptioningWindow {
  private view: CaptioningWindowView | undefined;

  constructor(private readonly options: CaptioningWindowOptions) {
    options.ipc.handle(CAPTIONING_CHANNELS.save, (event, input) => this.save(event.sender, input));
  }

  /** Opens the window, or focuses the one open. */
  open(): void {
    if (this.view !== undefined) {
      this.view.focus();
      return;
    }
    const view = this.options.createWindow();
    this.view = view;
    view.onReady(() => view.send(CAPTIONING_CHANNELS.snapshot, this.snapshot()));
    view.onClosed(() => {
      if (this.view === view) this.view = undefined;
    });
  }

  // A save from the open window's page, checked and saved by the setting; any other, and one the setting could not
  // write, is refused.
  private save(sender: unknown, input: unknown): SaveAnswer {
    const setting = this.options.setting();
    if (setting === undefined || this.view?.isFrom(sender) !== true) return NOT_SAVED;
    try {
      const result = setting.choose(input);
      return result.saved ? SAVED : { saved: false, message: REFUSALS[result.refusal] };
    } catch {
      return NOT_SAVED;
    }
  }

  private snapshot(): CaptioningSnapshot {
    const { captioner, customCommand = '' } = this.options.setting()?.choice ?? CAPTIONING_OFF;
    return { captioner, customCommand };
  }
}
