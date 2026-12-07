// The tray popover's main-side controller, Electron-free so tests can pass stand-ins. It hosts self-contained panels and
// replays each channel's latest snapshot on every page load, so the page never misses state. An intent from any sender
// but the popover's own page is refused with a fixed answer and never reaches the panel. Nothing here logs.

export type PopoverPanel = {
  snapshotChannel: string;
  /** Handlers by IPC channel; each answers the page. */
  intents: Readonly<Record<string, (input: unknown) => unknown>>;
  start(publish: (snapshot: unknown) => void): void;
  /** The popover was opened or shown again. */
  opened?(): void;
};
export type IntentRefusal = { ok: false; message: string };
/** The window seam main.ts builds from a BrowserWindow. */
export type PopoverWindowView = {
  send(channel: string, snapshot: unknown): void;
  show(): void;
  /** Whether an IPC message came from this window's own webContents. */
  isFrom(sender: unknown): boolean;
  /** Fires on the first load and again after every reload. */
  onReady(listener: () => void): void;
  onClosed(listener: () => void): void;
};
export type PopoverIpc = { handle(channel: string, handler: (event: { sender: unknown }, input: unknown) => unknown): void };
export type PopoverWindowOptions = { createWindow: () => PopoverWindowView; ipc: PopoverIpc; panels: readonly PopoverPanel[] };

/** The page asks main to hide the popover (Escape with no dialog open); popover-preload.cts names it again. */
export const POPOVER_HIDE_CHANNEL = 'popover:hide';
/** Main tells the page, once, which panel to select; popover-preload.cts names it again. */
export const POPOVER_SELECT_CHANNEL = 'popover:select';
/** Never says why the intent was refused or failed. */
export const INTENT_REFUSED: IntentRefusal = { ok: false, message: 'That didn’t work. Close the panel and try again.' };

export class PopoverWindow {
  private view: PopoverWindowView | undefined;
  private ready = false;
  private readonly snapshots = new Map<string, unknown>();
  // Sent once when the page is ready; never replayed on a reload.
  private pendingSelect: string | undefined;

  constructor(private readonly options: PopoverWindowOptions) {
    for (const panel of options.panels) {
      for (const [channel, handler] of Object.entries(panel.intents)) options.ipc.handle(channel, (event, input) => this.intent(event.sender, handler, input));
      panel.start((snapshot) => this.publish(panel.snapshotChannel, snapshot));
    }
  }

  /** Opens or re-shows the popover, optionally on one panel; every panel is told either way. */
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

  private select(panelId: string): void {
    this.pendingSelect = this.ready ? undefined : panelId;
    if (this.ready) this.view?.send(POPOVER_SELECT_CHANNEL, panelId);
  }

  private publish(channel: string, snapshot: unknown): void {
    this.snapshots.set(channel, snapshot);
    if (this.ready) this.view?.send(channel, snapshot);
  }

  // Only the open window's own page may reach a panel.
  private async intent(sender: unknown, handler: (input: unknown) => unknown, input: unknown): Promise<unknown> {
    if (this.view?.isFrom(sender) !== true) return INTENT_REFUSED;
    try {
      return await handler(input);
    } catch {
      return INTENT_REFUSED;
    }
  }
}
