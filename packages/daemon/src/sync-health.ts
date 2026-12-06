// The live sync's health for the menu-bar status (F023), split from sync.ts, which reports each pass's outcome here:
// when sync last confirmed a pass (its end; a pass with nothing to send counts), and whether sync is failing
// persistently: a run of failed passes with no confirmed one for the threshold (a minute; tests shorten it), counted from
// the start of the run's first failed pass. A timer raises it at that mark, and a failure that lands past it raises it at
// once; the next confirmed pass clears it. While the Mac sleeps the run is forgotten and the timer cleared, so counting
// restarts with the first failure of a pass begun after waking (a pass in flight across the sleep that fails is ignored).
// Each change of either value reaches onChange. Nothing here logs.

/** What the status shows of sync: when it last confirmed a pass (epoch ms; undefined before the first), and whether it is failing. */
export type SyncHealthView = { lastSyncedAt: number | undefined; failing: boolean };
export type SyncHealthOptions = {
  /** How long a run of failed passes lasts before sync counts as failing. */
  errorAfterMs: number;
  /** Each change of the last confirmed pass or of failing. */
  onChange: () => void;
};

/** The default threshold: a minute with no confirmed pass. */
export const SYNC_ERROR_AFTER_MS = 60 * 1_000;

export class SyncHealth {
  private lastSyncedAt: number | undefined;
  private failing = false;
  // The start of the current run of failed passes' first pass, and the timer that raises failing at its mark.
  private failingSince: number | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  // When the Mac last slept: a failed pass that started before it does not count.
  private suspendedAt: number | undefined;
  private stopped = false;

  constructor(private readonly options: SyncHealthOptions) {}

  get view(): SyncHealthView {
    return { lastSyncedAt: this.lastSyncedAt, failing: this.failing };
  }

  /** A pass that started at `startedAt` ended: confirmed, or not. */
  passEnded(confirmed: boolean, startedAt: number): void {
    if (this.stopped) return;
    if (confirmed) this.confirmed();
    else this.failed(startedAt);
  }

  /** The Mac sleeps: the run of failures is forgotten, and its timer cleared. */
  suspended(): void {
    this.suspendedAt = Date.now();
    this.forgetRun();
  }

  /** Sync stopped: nothing changes from now on. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private forgetRun(): void {
    this.failingSince = undefined;
    clearTimeout(this.timer);
  }

  private confirmed(): void {
    this.forgetRun();
    this.lastSyncedAt = Date.now();
    this.failing = false;
    this.options.onChange();
  }

  // The first failure of a run arms the timer for the run's mark (or raises failing at once, past it); a pass begun
  // before the last sleep is not part of any run.
  private failed(startedAt: number): void {
    if (this.failingSince !== undefined || startedAt <= (this.suspendedAt ?? -Infinity)) return;
    this.failingSince = startedAt;
    this.timer = setTimeout(() => this.raise(), startedAt + this.options.errorAfterMs - Date.now());
  }

  private raise(): void {
    if (this.failing || this.stopped) return;
    this.failing = true;
    this.options.onChange();
  }
}
