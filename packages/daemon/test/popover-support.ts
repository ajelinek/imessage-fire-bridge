// F017: the tray popover's main-side controller (popover-window.ts) on stand-ins for Electron's window and ipcMain, as
// main.ts wires the real ones: each window the controller makes records what main sent its page (by channel), how often
// it was shown, and its page's load (ready) and close; an intent is invoked as the page's preload would, from the open
// window's page unless the test names another sender; and (F019) the popover opened with its page ready, and the last
// snapshot a channel was sent. Shared by popover-window.test.ts, pause.test.ts and each panel's test
// (pending-sends-panel, send-history-panel, trusted-people-panel and settings-panel); modeled on captioning-support's
// captioningWindowStandIn, which drives another controller with another view.
import { PopoverWindow, type PopoverPanel, type PopoverWindowView } from '../src/popover-window.js';

/** One snapshot main sent the window's page. */
export type SentSnapshot = { channel: string; snapshot: unknown };
/** A window the controller made: what its page was sent, how often it was shown, its page's load and its close. */
export type PopoverWindowStandIn = {
  sent: SentSnapshot[];
  shown: number;
  closed: boolean;
  /** The window's page, as an IPC event names its sender. */
  sender: object;
  /** Its page finished loading (first open, or a reload). */
  ready(): void;
  close(): void;
  /** The snapshots its page was sent on this channel, in order. */
  snapshots(channel: string): unknown[];
};
export type PopoverStandIn = {
  controller: PopoverWindow;
  windows: PopoverWindowStandIn[];
  /** Invokes the intent on this channel with this input, from this sender (the last window's page unless given). */
  intent(channel: string, input: unknown, sender?: unknown): Promise<unknown>;
};

/** The popover's controller for these panels, on window and IPC stand-ins. */
export function popoverStandIn(panels: readonly PopoverPanel[]): PopoverStandIn {
  const windows: PopoverWindowStandIn[] = [];
  const handlers = new Map<string, (event: { sender: unknown }, input: unknown) => unknown>();
  const createWindow = (): PopoverWindowView => {
    const readyListeners: (() => void)[] = [];
    const closedListeners: (() => void)[] = [];
    const window: PopoverWindowStandIn = {
      sent: [],
      shown: 0,
      closed: false,
      sender: {},
      ready: () => readyListeners.forEach((listener) => listener()),
      close: () => {
        window.closed = true;
        closedListeners.forEach((listener) => listener());
      },
      snapshots: (channel) => window.sent.filter((sent) => sent.channel === channel).map(({ snapshot }) => snapshot),
    };
    windows.push(window);
    return {
      send: (channel, snapshot) => void window.sent.push({ channel, snapshot }),
      show: () => void (window.shown += 1),
      isFrom: (sender) => sender === window.sender,
      onReady: (listener) => void readyListeners.push(listener),
      onClosed: (listener) => void closedListeners.push(listener),
    };
  };
  const controller = new PopoverWindow({ createWindow, ipc: { handle: (channel, handler) => void handlers.set(channel, handler) }, panels });
  const intent = async (channel: string, input: unknown, sender: unknown = windows.at(-1)?.sender): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (handler === undefined) throw new Error(`the controller handles no ${channel}`);
    return handler({ sender }, input);
  };
  return { controller, windows, intent };
}

/** The popover's controller for these panels, on stand-ins, opened, with its page ready. */
export function openedPopover(panels: readonly PopoverPanel[]): PopoverStandIn {
  const stand = popoverStandIn(panels);
  stand.controller.open();
  stand.windows[0]?.ready();
  return stand;
}

/** The last snapshot the popover's open window was sent on this channel; undefined before any. */
export function latestSnapshot(stand: PopoverStandIn, channel: string): unknown {
  return stand.windows.at(-1)?.snapshots(channel).at(-1);
}
