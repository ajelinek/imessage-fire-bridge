// What every tray popover panel that shows a list the bridge owns does, main side (extracted from F017's Pending Sends
// panel on F018's Trusted People panel): its snapshot is the bridge's own answer, refetched when the popover opens, on
// becoming linked, after every intent's answer, on the page's Try Again, and on any other change the panel names; at most
// one fetch runs, with one more after it when asked meanwhile. Outside Linked the snapshot says so. An intent's bridge
// call is made only while linked, and answered with the panel's line for what it did, or why not: the panel's line for
// the bridge's refusal (by HTTP status), or a fixed one. Nothing here logs, so nothing a list holds reaches a log.
import type { AppStatus, BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import type { PopoverPanel } from './popover-window.js';

/** What a panel shows: not linked, the first list loading, a list that couldn't be fetched, or the bridge's answer. */
export type BridgePanelSnapshot<Loaded extends object> = { state: 'notLinked' } | { state: 'loading' } | { state: 'failed'; message: string } | ({ state: 'loaded' } & Loaded);
/** The answer to an intent: whether it changed anything, and the line the page shows. */
export type IntentAnswer = { ok: boolean; message: string };
/** The core a panel reads its status from and makes its bridge calls through. */
export type BridgePanelCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus'>;
/** A panel's channels the shared logic answers: its snapshot, and the page's Try Again. */
export type BridgePanelChannels = { snapshot: string; refresh: string };
/** What a panel shows and how it says it: its fetch, its lines for the bridge's refusals, and its other refresh triggers. */
export type BridgePanelOptions<Loaded extends object> = {
  fetch: (options: BridgeCallOptions) => Promise<Loaded>;
  refusals: Readonly<Record<number, string>>;
  /** Registers a refresh on some other change (Pending Sends: every outbox change). */
  onChange?: (refresh: () => void) => void;
};

export const NOT_LINKED: IntentAnswer = { ok: false, message: 'This Mac isn’t linked to a bridge. Link it from the menu bar menu.' };
const LOAD_FAILED = 'The bridge didn’t answer. Try again in a moment.';
const CALL_FAILED = 'Couldn’t reach the bridge. Try again in a moment.';

export class BridgePanel<Loaded extends object> {
  private publish: (snapshot: BridgePanelSnapshot<Loaded>) => void = () => {};
  // Whether the core is linked, as last published; undefined until started.
  private linked: boolean | undefined;
  // The fetch in progress, and whether another was asked for meanwhile.
  private fetching: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly core: BridgePanelCore,
    private readonly options: BridgePanelOptions<Loaded>,
  ) {}

  /** The panel for the popover's controller (popover-window.ts): these intents, and its snapshots and Try Again. */
  popoverPanel({ snapshot, refresh }: BridgePanelChannels, intents: PopoverPanel['intents']): PopoverPanel {
    return {
      snapshotChannel: snapshot,
      intents: { ...intents, [refresh]: () => this.refresh() },
      start: (publish) => this.start(publish),
      opened: () => this.refresh(),
    };
  }

  start(publish: (snapshot: BridgePanelSnapshot<Loaded>) => void): void {
    this.publish = publish;
    this.core.onStatus((status) => this.statusChanged(status));
    this.options.onChange?.(() => this.refresh());
    this.statusChanged(this.core.status);
  }

  /** Fetches the bridge's answer while linked (or once more after the fetch in progress). */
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

  /**
   * Makes the call through the bridge while linked, answered by `answerOf`, or why not (the panel's line for the
   * bridge's refusal, or a fixed one); then refetches.
   */
  async change<T>(call: (options: BridgeCallOptions) => Promise<T>, answerOf: (answer: T) => IntentAnswer): Promise<IntentAnswer> {
    if (this.core.status?.state !== 'linked') return NOT_LINKED;
    try {
      return answerOf(await this.core.callBridge(call));
    } catch (error) {
      return { ok: false, message: (error instanceof BridgeRefusalError ? this.options.refusals[error.status] : undefined) ?? CALL_FAILED };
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
      const loaded = await this.core.callBridge((options) => this.options.fetch(options));
      if (this.linked === true) this.publish({ state: 'loaded', ...loaded });
    } catch {
      if (this.linked === true) this.publish({ state: 'failed', message: LOAD_FAILED });
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}
