// Whether the newest page of send history holds a failure newer than the owner's last look at History. Memory only:
// after a restart the page's failures show again until History is opened. Nothing here logs.
import type { SendHistory } from '../../function/src/send-history.js';

// Unconfirmed counts too: it may have been sent, so the owner checks Messages.
const NEEDS_ATTENTION: ReadonlySet<string> = new Set(['failed', 'unconfirmed']);

export class FailedSends {
  // Failures up to this time (epoch ms) have been seen.
  private seenThrough = 0;
  private failedAt: number[] = [];
  private readonly listeners = new Set<() => void>();

  get active(): boolean {
    return this.failedAt.some((at) => at > this.seenThrough);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  observe(history: SendHistory): void {
    this.changing(() => {
      this.failedAt = history.sends.flatMap((send) => (NEEDS_ATTENTION.has(send.status) ? failedTime(send) : []));
    });
  }

  /** The owner opened History. */
  seen(): void {
    this.changing(() => {
      this.seenThrough = Math.max(this.seenThrough, ...this.failedAt);
    });
  }

  private changing(change: () => void): void {
    const before = this.active;
    change();
    if (this.active !== before) for (const listener of this.listeners) listener();
  }
}

// updatedAt, falling back to createdAt when it is missing or unparseable.
function failedTime({ updatedAt, createdAt }: SendHistory['sends'][number]): number[] {
  return [updatedAt, createdAt].map((iso) => Date.parse(iso ?? '')).filter((at) => !Number.isNaN(at)).slice(0, 1);
}
