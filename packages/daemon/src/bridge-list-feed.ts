// A tray popover panel's snapshot from the bridge (F017's Pending Sends, F021's Send History, F025's Settings), main
// side: the one owner of the snapshot is the bridge, and the feed only refetches it, through the core's bridge calls,
// when the popover opens, on every change to the open send requests while linked (a request leaving the open set, i.e.
// finishing, is one; a panel may opt out), on becoming linked, after each change the panel makes, and on the page's
// refresh intent (Try Again). At most one fetch runs, with one more after it when asked meanwhile. Its snapshot says not
// linked outside Linked, loading on becoming linked, failed with the panel's fixed message (never the error's), or the
// bridge's answer. Each panel gives its own bridge call and failure message, and its own intents beside refresh; a
// change through the bridge is answered from its result or with a fixed line (not linked, the panel's line for the
// bridge's refusal status, else "couldn't reach"). Also the shape checks of the page's untrusted input. Nothing here
// logs.
import type { AppStatus } from './app-status.js';
import type { BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';

/** What a feed's panel shows: not linked, the first fetch loading, a fetch that failed, or the bridge's answer. */
export type BridgeListSnapshot<Loaded extends object> = { state: 'notLinked' } | { state: 'loading' } | { state: 'failed'; message: string } | ({ state: 'loaded' } & Loaded);
/** The core a feed reads its status from and makes its bridge calls through. */
export type BridgeListCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus' | 'onOutboxChange'>;
/** A list panel's channels: its snapshot's, and its refresh intent's. */
export type BridgeListChannels = { snapshot: string; refresh: string };
/** When a feed refetches beyond its defaults: on every change to the open send requests unless a panel opts out. */
export type BridgeListOptions = { refetchOnOutboxChange?: boolean };
/** A change through the bridge: the call, its answer from the result, the answer to a failure's line, and the lines by refusal status. */
export type BridgeChange<Result, Answer> = {
  call: (options: BridgeCallOptions) => Promise<Result>;
  answer: (result: Result) => Answer;
  failed: (message: string) => Answer;
  refusals: Readonly<Record<number, string>>;
};

/** The failed snapshot's fixed message: it never quotes the failure. */
export const LOAD_FAILED = 'The bridge didn’t answer. Try again in a moment.';
// A change's line when the Mac isn't linked, and when its call failed with no refusal line of the panel's.
const NOT_LINKED_LINE = 'This Mac isn’t linked to a bridge. Link it from the menu bar menu.';
const CALL_FAILED = 'Couldn’t reach the bridge. Try again in a moment.';

export class BridgeListFeed<Loaded extends object> {
  private publish: (snapshot: BridgeListSnapshot<Loaded>) => void = () => {};
  // Whether the core is linked, as last published; undefined until started.
  private linked: boolean | undefined;
  // The fetch in progress, and whether another was asked for meanwhile.
  private fetching: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly core: BridgeListCore,
    private readonly fetchList: (options: BridgeCallOptions) => Promise<Loaded>,
    private readonly failedMessage: string,
    private readonly options: BridgeListOptions = {},
  ) {}

  /** The popover panel this feed publishes: its snapshot, refresh and these other intents; it refreshes on every open. */
  panel(channels: BridgeListChannels, intents: PopoverPanel['intents'] = {}): PopoverPanel {
    return {
      snapshotChannel: channels.snapshot,
      intents: { ...intents, [channels.refresh]: () => this.refresh() },
      start: (publish) => this.start(publish),
      opened: () => this.refresh(),
    };
  }

  start(publish: (snapshot: BridgeListSnapshot<Loaded>) => void): void {
    this.publish = publish;
    this.core.onStatus((status) => this.statusChanged(status));
    if (this.options.refetchOnOutboxChange !== false) this.core.onOutboxChange(() => this.refresh());
    this.statusChanged(this.core.status);
  }

  /** Fetches the bridge's list while linked (or once more after the fetch in progress). */
  refresh(): void {
    if (this.linked !== true) return;
    if (this.fetching !== undefined) {
      this.again = true;
      return;
    }
    this.fetching = this.fetchUntilCurrent().finally(() => {
      this.fetching = undefined;
    });
  }

  /** Makes the change through the bridge while linked: its answer, or a failure's (not linked, refused, unreachable); then refetches. */
  async change<Result, Answer>({ call, answer, failed, refusals }: BridgeChange<Result, Answer>): Promise<Answer> {
    if (this.core.status?.state !== 'linked') return failed(NOT_LINKED_LINE);
    try {
      return answer(await this.core.callBridge(call));
    } catch (error) {
      return failed((error instanceof BridgeRefusalError ? refusals[error.status] : undefined) ?? CALL_FAILED);
    } finally {
      this.refresh();
    }
  }

  // Becoming linked shows the list loading and fetches it; leaving Linked says so.
  private statusChanged(status: AppStatus | undefined): void {
    const linked = status?.state === 'linked';
    if (linked === this.linked) return;
    this.linked = linked;
    if (!linked) {
      this.publish({ state: 'notLinked' });
      return;
    }
    this.publish({ state: 'loading' });
    this.refresh();
  }

  private async fetchUntilCurrent(): Promise<void> {
    do {
      this.again = false;
      await this.fetchOnce();
    } while (this.again && this.linked === true);
  }

  private async fetchOnce(): Promise<void> {
    try {
      const loaded = await this.core.callBridge(this.fetchList);
      if (this.linked === true) this.publish({ state: 'loaded', ...loaded });
    } catch {
      if (this.linked === true) this.publish({ state: 'failed', message: this.failedMessage });
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}
