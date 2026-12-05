// What the tray popover's panels share, main side (F017's Pending Sends, F025's Settings): a snapshot of something the
// bridge owns, fetched through the core's bridge calls while linked (on becoming linked and whenever the panel asks: at
// most one fetch runs, with one more after it when asked meanwhile), published as loading, loaded, failed with a fixed
// line, or not linked outside Linked; a change made through the bridge while linked, answered from its result or with a
// fixed line for a call that failed (by the bridge's refusal status, else "couldn't reach"), then refetched; and the
// shape checks of the page's untrusted input. Nothing here logs.
import type { AppStatus, BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';

/** The core a panel reads its status from and makes its bridge calls through. */
export type PanelCore = Pick<BridgeApp, 'status' | 'callBridge' | 'onStatus'>;
/** A panel's snapshot outside its loaded state: not linked, the first fetch loading, or a fetch that failed. */
export type UnloadedSnapshot = { state: 'notLinked' } | { state: 'loading' } | { state: 'failed'; message: string };
/** How a panel reads its snapshot: the bridge call, and the loaded snapshot of its result. */
export type SnapshotSource<T, Loaded> = { fetch: (options: BridgeCallOptions) => Promise<T>; loaded: (result: T) => Loaded };
/** A change through the bridge: the call, its answer from the result, the answer to a failure's line, and the lines by refusal status. */
export type BridgeChange<T, Answer> = {
  call: (options: BridgeCallOptions) => Promise<T>;
  answer: (result: T) => Answer;
  failed: (message: string) => Answer;
  refusals: Readonly<Record<number, string>>;
};

/** The line for a change asked of a Mac that isn't linked. */
export const NOT_LINKED_LINE = 'This Mac isn’t linked to a bridge. Link it from the menu bar menu.';
const LOAD_FAILED = 'The bridge didn’t answer. Try again in a moment.';
const CALL_FAILED = 'Couldn’t reach the bridge. Try again in a moment.';

/** A panel's view of the bridge: its snapshot, kept current while linked, and its changes. */
export class BridgeView<T, Loaded> {
  private publish: (snapshot: Loaded | UnloadedSnapshot) => void = () => {};
  // Whether the core is linked, as last published; undefined until started.
  private linked: boolean | undefined;
  // The fetch in progress, and whether another was asked for meanwhile.
  private fetching: Promise<void> | undefined;
  private again = false;

  constructor(
    private readonly core: PanelCore,
    private readonly source: SnapshotSource<T, Loaded>,
  ) {}

  start(publish: (snapshot: Loaded | UnloadedSnapshot) => void): void {
    this.publish = publish;
    this.core.onStatus((status) => this.statusChanged(status));
    this.statusChanged(this.core.status);
  }

  /** Fetches the snapshot while linked (or once more after the fetch in progress). */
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

  // Becoming linked shows the snapshot loading and fetches it; leaving Linked says so.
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
      const result = await this.core.callBridge(this.source.fetch);
      if (this.linked === true) this.publish(this.source.loaded(result));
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
