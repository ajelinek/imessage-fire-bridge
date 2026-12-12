// Main-side feed for a tray popover panel whose data the bridge owns: it refetches on open, on outbox changes, on
// linking, after each change and on refresh, with at most one fetch running. Failures show fixed lines, never the
// error's text. The core (callBridge) logs each failure.
import type { AppStatus } from './app-status.js';
import type { BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';

export type BridgeListSnapshot<Loaded extends object> = { state: 'notLinked' } | { state: 'loading' } | { state: 'failed'; message: string } | ({ state: 'loaded' } & Loaded);
export type BridgeListCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus' | 'onOutboxChange'>;
export type BridgeListChannels = { snapshot: string; refresh: string };
/** A panel may opt out of refetching on every change to the open send requests. */
export type BridgeListOptions = { refetchOnOutboxChange?: boolean };
/** `refusals` maps a bridge refusal status to the panel's line for it. */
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

  /** The popover panel this feed publishes; it refreshes on every open. */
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

  /** Answers a failure (not linked, refused, unreachable) with a fixed line; always refetches after. */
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
