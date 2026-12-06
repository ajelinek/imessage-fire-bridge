// The failed-send attention source (F023): whether the bridge's newest page of send history holds a failed (or
// unconfirmed) request newer than the last time the owner opened History. Memory only: after a restart the page's
// failures show again until History is opened. Nothing here logs.
import type { SendHistory } from '../../function/src/send-history.js';

// The statuses that count as a failure here: failed, and unconfirmed (it may have been sent; the owner checks Messages).
const NEEDS_ATTENTION: ReadonlySet<string> = new Set(['failed', 'unconfirmed']);

export class FailedSends {
  // Failures up to this time (epoch ms) have been seen; and when each failure on the last page observed failed.
  private seenThrough = 0;
  private failedAt: number[] = [];
  private readonly listeners = new Set<() => void>();

  /** Whether the last page observed holds a failure the owner hasn't seen. */
  get active(): boolean {
    return this.failedAt.some((at) => at > this.seenThrough);
  }

  /** Each change of whether a failure is unseen, until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The bridge's newest page of history, as main gave it to the Send History page. */
  observe(history: SendHistory): void {
    this.changing(() => {
      this.failedAt = history.sends.flatMap((send) => (NEEDS_ATTENTION.has(send.status) ? failedTime(send) : []));
    });
  }

  /** The owner opened History: every failure on the last page observed is seen. */
  seen(): void {
    this.changing(() => {
      this.seenThrough = Math.max(this.seenThrough, ...this.failedAt);
    });
  }

  // Makes the change, telling every listener when it changed whether a failure is unseen.
  private changing(change: () => void): void {
    const before = this.active;
    change();
    if (this.active !== before) for (const listener of this.listeners) listener();
  }
}

// When a failed request failed: its updatedAt, or else (missing or unparseable) its createdAt; none when neither parses.
function failedTime({ updatedAt, createdAt }: SendHistory['sends'][number]): number[] {
  return [updatedAt, createdAt].map((iso) => Date.parse(iso ?? '')).filter((at) => !Number.isNaN(at)).slice(0, 1);
}
