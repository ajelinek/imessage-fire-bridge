// The failed-send attention source (F023): whether the bridge's newest page of send history (F021, which the Send History
// panel fetches) holds a failed (or unconfirmed) request the owner hasn't seen yet. The acknowledgment is kept on this
// Mac, in its own file in the app's data folder (failed-sends.json: the bridge's URL and a time, nothing else), and
// moves forward only when the Send History page says it has shown failures up to a time, never past the newest failure
// main last gave it. A file for another bridge, missing or unreadable, acknowledges nothing; with no data folder it is
// kept in memory. A later failure raises it again. Each change of whether one is unseen reaches every listener. Nothing
// here logs.
import { join } from 'node:path';
import type { SendHistory } from '../../function/src/send-history.js';
import { readJsonFile, safeInteger, writeJsonFile } from './json-file.js';

export type FailedSendsOptions = {
  /** The app's data folder; memory only when omitted. */
  userDataDir?: string | undefined;
  /** The bridge the acknowledgment belongs to. */
  bridgeUrl: URL;
};

const FAILED_SENDS_FILE = 'failed-sends.json';
// The statuses that count as a failure here: failed, and unconfirmed (it may have been sent; the owner checks Messages).
const NEEDS_ATTENTION: ReadonlySet<string> = new Set(['failed', 'unconfirmed']);

export class FailedSends {
  // Failures up to this time (epoch ms) have been seen; and when each failure on the last page observed failed.
  private seenThrough: number;
  private failedAt: number[] = [];
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: FailedSendsOptions) {
    this.seenThrough = this.read();
  }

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

  /**
   * The Send History page says it has shown failures up to this time (an ISO date, untrusted): acknowledged up to it, or
   * to the newest failure observed if earlier, and saved when that moves the acknowledgment forward.
   */
  seen(through: unknown): void {
    const shown = typeof through === 'string' ? Date.parse(through) : Number.NaN;
    const acknowledged = Math.min(shown, Math.max(...this.failedAt));
    if (!(acknowledged > this.seenThrough)) return;
    this.changing(() => {
      this.seenThrough = acknowledged;
      this.save();
    });
  }

  // Makes the change, telling every listener when it changed whether a failure is unseen.
  private changing(change: () => void): void {
    const before = this.active;
    change();
    if (this.active !== before) for (const listener of this.listeners) listener();
  }

  // The acknowledgment saved for this bridge; nothing acknowledged for a missing, unreadable or other bridge's file.
  private read(): number {
    const path = this.path();
    const saved = path === undefined ? undefined : readJsonFile(path);
    return (saved?.['bridge'] === this.options.bridgeUrl.href ? safeInteger(saved['seenThrough']) : undefined) ?? 0;
  }

  private save(): void {
    const path = this.path();
    if (path !== undefined) writeJsonFile(path, { bridge: this.options.bridgeUrl.href, seenThrough: this.seenThrough });
  }

  private path(): string | undefined {
    const { userDataDir } = this.options;
    return userDataDir === undefined ? undefined : join(userDataDir, FAILED_SENDS_FILE);
  }
}

// When a failed request failed: its updatedAt, or else (missing or unparseable) its createdAt; none when neither parses.
function failedTime({ updatedAt, createdAt }: SendHistory['sends'][number]): number[] {
  return [updatedAt, createdAt].map((iso) => Date.parse(iso ?? '')).filter((at) => !Number.isNaN(at)).slice(0, 1);
}
