// The captions live sync waits for (F008, sync.ts): while captioning is on, a new message with attachments to caption
// holds back itself and the rows after it until its captions are settled. The first time such a row is read its job
// starts: one job at a time, the message's attachments captioned in order (captioner.ts) within one shared wait (2
// minutes; tests shorten it). Once the job settles, with captions or with none (a captioner that failed, printed
// nothing or ran past the wait, which is killed), its captions are kept in memory by ROWID and sync runs a pass, which
// sends the row; they are forgotten once the watermark passes the row, at a rebuild and when sync stops, after which
// no job starts (a restart captions the row anew). Captioning switched off settles a held row with no captions at
// once, ending its job. Log lines carry the row's ROWID, counts, a failure's kind and exit code, and durations only:
// never the file's path, the command or a caption.
import type { ChatDbAttachment } from './chat-db.js';
import { runCaptioner, type CaptionRun } from './captioner.js';
import type { CaptioningChoice } from './captioning-setting.js';
import type { Logger } from './logger.js';

export type CaptionQueueOptions = {
  /** The owner's captioning choice now (read at each row's check, so a change takes effect at the next pass). */
  choice: () => CaptioningChoice;
  /** How long a message waits for its captions (CAPTION_WAIT_MS when omitted). */
  waitMs?: number;
  /** Where the presets' CLIs are looked for (the captioner's default search path when omitted). */
  searchPath?: readonly string[];
  logger: Logger;
  /** A job settled: sync runs a pass to send its row. */
  onSettled: () => void;
};
/** The job in progress: its row, and the abort that ends it (switched off, another row, a rebuild or a stop). */
type Job = { rowid: number; abort: AbortController };

const CAPTION_WAIT_MS = 2 * 60 * 1_000;
// How each kind of failed run reads in its log line.
const FAILURE_REASONS: Readonly<Record<Exclude<CaptionRun['outcome'], 'captioned' | 'exited'>, string>> = {
  empty: 'printed nothing',
  timedOut: 'timed out',
  notFound: 'captioner not found',
  outputTooLong: 'printed too much',
  missingFile: 'file missing',
  failed: 'could not run',
};

export class CaptionQueue {
  // The captions of each settled row, by attachment ID.
  private readonly settled = new Map<number, ReadonlyMap<string, string>>();
  private job: Job | undefined;
  private stopped = false;

  constructor(private readonly options: CaptionQueueOptions) {}

  /**
   * Whether this row waits for its captions: captioning is on, it has attachments to caption and its captions are not
   * settled. The first time it waits, its job starts (ending any other); switched off, a job in progress ends.
   */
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

  /** The captions made for this row's attachments, by attachment ID; none for a row not captioned. */
  captions(rowid: number): ReadonlyMap<string, string> | undefined {
    return this.settled.get(rowid);
  }

  /** The watermark passed these rows: their captions are forgotten. */
  forgetThrough(rowid: number): void {
    for (const settled of this.settled.keys()) if (settled <= rowid) this.settled.delete(settled);
  }

  /** A rebuild: every caption is forgotten, and the job in progress ends (its captioner killed). */
  clear(): void {
    this.endJob();
    this.settled.clear();
  }

  /** Sync stopped: as at a rebuild, and no job starts again (a row still waiting stays held, captioned at the next launch). */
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

  // Captions the attachments in order within the one wait; once done (and unless the job was ended meanwhile), the row
  // settles with its captions and sync runs a pass.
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

// A failed run's log line: its row, its kind (with the exit code) and its duration only.
function failedLine(rowid: number, { outcome, exitCode, durationMs }: CaptionRun): string {
  const reason = outcome === 'exited' || outcome === 'captioned' ? `exited ${exitCode ?? '-'}` : FAILURE_REASONS[outcome];
  return `attachment caption failed for row ${rowid}: ${reason} after ${durationMs} ms`;
}
