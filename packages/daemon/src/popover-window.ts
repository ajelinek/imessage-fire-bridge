// The tray popover's main-side controller (F017; D05 §1, §3, §6), with no Electron in it, as captioning-window.ts is for
// the Captioning window: main.ts gives it the real BrowserWindow (through createWindow) and ipcMain, tests give it
// stand-ins. The popover hosts panels, each a self-contained module (e.g. pending-sends-panel.ts) that publishes
// snapshots on its own channel and answers its own intents. Main keeps each channel's latest snapshot: a publish is sent
// at once while the window's page is ready, and every page load (the first open, and any reload) replays the latest
// snapshot of every channel, so the page never misses state. Each panel's intents are handled here once, at
// construction; one from any sender but the popover's own page is refused with a fixed answer and never reaches the
// panel, as is one whose handler fails. One window at a time: opening it again shows it, and each open tells every panel
// (which may refresh); closed, it is forgotten. A later panel adds one entry to main.ts's panels array, one to the
// preload's PANELS table and one script line to renderer/popover.html. Nothing here logs. F023: opened on a panel, it
// sends the page one select message naming it once the page is ready (at once when it is), never replayed on a reload.

/** A popover panel, as the controller hosts it. */
export type PopoverPanel = {
  /** The channel its snapshots go to the page on. */
  snapshotChannel: string;
  /** Its intents' handlers, by IPC channel; each answers the page. */
  intents: Readonly<Record<string, (input: unknown) => unknown>>;
  /** Starts it: it publishes each new snapshot through `publish` from then on. */
  start(publish: (snapshot: unknown) => void): void;
  /** The popover was opened (or shown again). */
  opened?(): void;
};
/** The answer to an intent main refuses, or one whose panel failed. */
export type IntentRefusal = { ok: false; message: string };
/** The window, as main.ts makes it from a BrowserWindow: sends to its page, shows it, and tells its page's IPC apart. */
export type PopoverWindowView = {
  send(channel: string, snapshot: unknown): void;
  show(): void;
  /** Whether an IPC message came from this window's page (its webContents). */
  isFrom(sender: unknown): boolean;
  /** Its page finished loading (the first time, or again after a reload). */
  onReady(listener: () => void): void;
  onClosed(listener: () => void): void;
};
/** ipcMain, as the controller uses it: a handler for an invoked channel. */
export type PopoverIpc = { handle(channel: string, handler: (event: { sender: unknown }, input: unknown) => unknown): void };
export type PopoverWindowOptions = { createWindow: () => PopoverWindowView; ipc: PopoverIpc; panels: readonly PopoverPanel[] };

/** The shell's own channel: the page asks main to hide the popover (Escape with no dialog open); popover-preload.cts names it again. */
export const POPOVER_HIDE_CHANNEL = 'popover:hide';
/** The shell's own channel (F023): main tells the page, once, to select the panel with this id; popover-preload.cts names it again. */
export const POPOVER_SELECT_CHANNEL = 'popover:select';
/** What the page is told when main refuses an intent, or its panel failed: never why. */
export const INTENT_REFUSED: IntentRefusal = { ok: false, message: 'That didn’t work. Close the panel and try again.' };

export class PopoverWindow {
  private view: PopoverWindowView | undefined;
  // Whether the open window's page has loaded, so a publish can be sent to it at once.
  private ready = false;
  // The latest snapshot of each panel's channel.
  private readonly snapshots = new Map<string, unknown>();
  // The panel the open window's page is to select once it is ready (F023), sent once.
  private pendingSelect: string | undefined;

  constructor(private readonly options: PopoverWindowOptions) {
    for (const panel of options.panels) {
      for (const [channel, handler] of Object.entries(panel.intents)) options.ipc.handle(channel, (event, input) => this.intent(event.sender, handler, input));
      panel.start((snapshot) => this.publish(panel.snapshotChannel, snapshot));
    }
  }

  /** Opens the popover, or shows the one open, on the panel with this id when given (F023); either way each panel is told. */
  open(panelId?: string): void {
    if (this.view === undefined) this.create();
    else this.view.show();
    if (panelId !== undefined) this.select(panelId);
    for (const panel of this.options.panels) panel.opened?.();
  }

  private create(): void {
    const view = this.options.createWindow();
    this.view = view;
    this.ready = false;
    this.pendingSelect = undefined;
    view.onReady(() => {
      if (this.view !== view) return;
      this.ready = true;
      for (const [channel, snapshot] of this.snapshots) view.send(channel, snapshot);
      if (this.pendingSelect !== undefined) this.select(this.pendingSelect);
    });
    view.onClosed(() => {
      if (this.view !== view) return;
      this.view = undefined;
      this.ready = false;
    });
  }

  // Tells the page to select this panel: at once while it is ready, else once when it next is.
  private select(panelId: string): void {
    this.pendingSelect = this.ready ? undefined : panelId;
    if (this.ready) this.view?.send(POPOVER_SELECT_CHANNEL, panelId);
  }

  private publish(channel: string, snapshot: unknown): void {
    this.snapshots.set(channel, snapshot);
    if (this.ready) this.view?.send(channel, snapshot);
  }

  // An intent from the open window's page, answered by its panel; any other, and one its panel fails, is refused.
  private async intent(sender: unknown, handler: (input: unknown) => unknown, input: unknown): Promise<unknown> {
    if (this.view?.isFrom(sender) !== true) return INTENT_REFUSED;
    try {
      return await handler(input);
    } catch {
      return INTENT_REFUSED;
    }
  }
}
