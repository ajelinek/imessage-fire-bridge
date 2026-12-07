// Live sync health for the menu-bar status: when a pass was last confirmed, and whether sync is failing persistently
// (failed passes with none confirmed for the threshold, counted from the run's first failed pass). Sleep forgets the run.
// Nothing here logs.

/** lastSyncedAt is epoch ms, undefined before the first confirmed pass. */
export type SyncHealthView = { lastSyncedAt: number | undefined; failing: boolean };
export type SyncHealthOptions = {
  /** How long a run of failed passes lasts before sync counts as failing. */
  errorAfterMs: number;
  onChange: () => void;
};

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

  passEnded(confirmed: boolean, startedAt: number): void {
    if (this.stopped) return;
    if (confirmed) this.confirmed();
    else this.failed(startedAt);
  }

  /** The Mac sleeps: forget the run of failures, so counting restarts with a pass begun after waking. */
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
