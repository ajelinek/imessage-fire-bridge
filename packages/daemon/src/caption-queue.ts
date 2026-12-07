// Holds back live sync at a message with attachments until their captions settle, one job at a time within one shared
// wait. Captions live in memory by ROWID until the watermark passes the row. Logs carry only ROWIDs, counts, failure
// kinds, exit codes and durations: never a file's path, the command or a caption.
import type { ChatDbAttachment } from './chat-db.js';
import { runCaptioner, type CaptionRun } from './captioner.js';
import type { CaptioningChoice } from './captioning-setting.js';
import type { Logger } from './logger.js';

export type CaptionQueueOptions = {
  /** Read at each row's check, so a change takes effect at the next pass. */
  choice: () => CaptioningChoice;
  waitMs?: number;
  searchPath?: readonly string[];
  logger: Logger;
  /** A job settled: sync runs a pass to send its row. */
  onSettled: () => void;
};
type Job = { rowid: number; abort: AbortController };

const CAPTION_WAIT_MS = 2 * 60 * 1_000;
const FAILURE_REASONS: Readonly<Record<Exclude<CaptionRun['outcome'], 'captioned' | 'exited'>, string>> = {
  empty: 'printed nothing',
  timedOut: 'timed out',
  notFound: 'captioner not found',
  outputTooLong: 'printed too much',
  missingFile: 'file missing',
  failed: 'could not run',
};

export class CaptionQueue {
  // Each settled row's captions, by attachment ID.
  private readonly settled = new Map<number, ReadonlyMap<string, string>>();
  private job: Job | undefined;
  private stopped = false;

  constructor(private readonly options: CaptionQueueOptions) {}

  /** Whether this row waits for captions; the first check starts its job, and captioning switched off ends any job. */
  holds(rowid: number, attachments: ChatDbAttachment[]): boolean {
    if (attachments.length === 0 || this.settled.has(rowid)) return false;
    const choice = this.options.choice();
    if (choice.captioner === 'off') {
      this.endJob();
      return false;
    }
    if (this.job?.rowid !== rowid && !this.stopped) this.startJob(rowid, attachments, choice);
    return true;
  }

  captions(rowid: number): ReadonlyMap<string, string> | undefined {
    return this.settled.get(rowid);
  }

  forgetThrough(rowid: number): void {
    for (const settled of this.settled.keys()) if (settled <= rowid) this.settled.delete(settled);
  }

  /** Forgets every caption and kills the job in progress. */
  clear(): void {
    this.endJob();
    this.settled.clear();
  }

  /** No job starts after this; a row still waiting stays held and is captioned at the next launch. */
  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private endJob(): void {
    this.job?.abort.abort();
    this.job = undefined;
  }

  private startJob(rowid: number, attachments: ChatDbAttachment[], choice: CaptioningChoice): void {
    this.endJob();
    const job = { rowid, abort: new AbortController() };
    this.job = job;
    void this.caption(job, attachments, choice);
  }

  // Settles the row with whatever captions it got, unless the job was ended meanwhile.
  private async caption(job: Job, attachments: ChatDbAttachment[], choice: CaptioningChoice): Promise<void> {
    const startedAt = Date.now();
    const signal = AbortSignal.any([AbortSignal.timeout(this.options.waitMs ?? CAPTION_WAIT_MS), job.abort.signal]);
    const captions = new Map<string, string>();
    for (const { guid, path } of attachments) {
      if (signal.aborted || path === null) continue;
      const run = await runCaptioner(path, choice, signal, { searchPath: this.options.searchPath });
      if (job.abort.signal.aborted) return;
      if (run.caption === undefined) this.options.logger.error(failedLine(job.rowid, run));
      else captions.set(guid, run.caption);
    }
    if (this.job !== job) return;
    this.job = undefined;
    this.settled.set(job.rowid, captions);
    this.options.logger.info(`captioned row ${job.rowid}: ${captions.size} of ${attachments.length} attachments in ${Date.now() - startedAt} ms`);
    this.options.onSettled();
  }
}

// Only the row, failure kind and duration: never the path, command or output.
function failedLine(rowid: number, { outcome, exitCode, durationMs }: CaptionRun): string {
  const reason = outcome === 'exited' || outcome === 'captioned' ? `exited ${exitCode ?? '-'}` : FAILURE_REASONS[outcome];
  return `attachment caption failed for row ${rowid}: ${reason} after ${durationMs} ms`;
}
