// Message sync's per-bridge history state: the only reader and writer of the watermark file. Tracks the confirmed ROWID,
// the change cursor, a history load's target (every load starts at ROWID 0) and the reset prompt. Logs are content-free.
import { join } from 'node:path';
import type { ChatDb } from './chat-db.js';
import { readJsonFile, safeInteger, writeJsonFile } from './json-file.js';
import type { Logger } from './logger.js';
import { loadFinishedLine, loadResumedLine, loadStartedLine, MOVED_BACK_LINE, RESET_STARTED_LINE } from './sync-log.js';

/** The menu's cloud-copy line: a load's whole percent, a reset's wipe, or up to date; plus the reset prompt. */
export type CloudCopyView = ({ kind: 'loading'; percent: number } | { kind: 'resetting' | 'upToDate' }) & { resetRecommended?: true };
/** target is set only while a load runs. */
type History = { rowid: number; target: number | undefined; recommended: boolean };
export type SavedHistory = History & { changedAt: number };
export type HistoryStateOptions = {
  userDataDir: string;
  bridgeUrl: URL;
  /** The change cursor, saved with the watermark. */
  changedAt: () => number | undefined;
  onCloudCopy?: (view: CloudCopyView) => void;
  logger: Pick<Logger, 'info'>;
};

const STATE_FILE = 'message-sync.json';
// A load never shows 100% until it finishes.
const MAX_LOADING_PERCENT = 99;

export class HistoryState {
  // Undefined until the state is known.
  private state: History | undefined;
  // Memory only: a crash mid-wipe leaves just the saved reset prompt.
  private resetting = false;
  private shownLine: string | undefined;
  private loadStartedAtMs = Date.now();

  constructor(private readonly options: HistoryStateOptions) {}

  /** The last ROWID the bridge confirmed. */
  get watermark(): number | undefined {
    return this.state?.rowid;
  }

  get view(): CloudCopyView | undefined {
    if (this.state === undefined) return undefined;
    const { rowid, target, recommended } = this.state;
    const percent = target === undefined || target <= 0 ? undefined : Math.min(Math.floor((rowid / target) * 100), MAX_LOADING_PERCENT);
    const line: CloudCopyView = this.resetting ? { kind: 'resetting' } : percent === undefined ? { kind: 'upToDate' } : { kind: 'loading', percent };
    return recommended ? { ...line, resetRecommended: true } : line;
  }

  /** Undefined for a missing or unreadable file, or one saved for another bridge. */
  saved(): SavedHistory | undefined {
    const saved = readJsonFile(this.path());
    const [rowid, changedAt, target] = [saved?.['rowid'], saved?.['changedAt'], saved?.['target']].map(safeInteger);
    if (saved?.['baseUrl'] !== this.options.bridgeUrl.href || rowid === undefined || changedAt === undefined) return undefined;
    return { rowid, changedAt, target, recommended: saved['resetRecommended'] === true };
  }

  /** Returns the watermark. */
  resume({ rowid, target, recommended }: SavedHistory): number {
    this.state = { rowid, target, recommended };
    if (target !== undefined) this.options.logger.info(loadResumedLine(target, rowid));
    this.loadStartedAtMs = Date.now();
    this.publish();
    return rowid;
  }

  /** Starts a load from ROWID 0 up to chat.db's current highest ROWID; a target of 0 finishes at once. */
  restart(target: number, recommended: boolean): void {
    this.state = { rowid: 0, target, recommended };
    this.options.logger.info(loadStartedLine(target));
    this.loadStartedAtMs = Date.now();
    this.advance(0);
  }

  /**
   * A restored backup can leave chat.db's highest ROWID ever issued below the watermark. Then a catch-up load from 0
   * starts and a reset is recommended; nothing is deleted, so sync never stalls.
   */
  checkMoved(chatDb: Pick<ChatDb, 'sequence' | 'maxRowid'>): void {
    const sequence = chatDb.sequence();
    if (this.state === undefined || this.resetting || sequence === undefined || sequence >= this.state.rowid) return;
    this.options.logger.info(MOVED_BACK_LINE);
    this.restart(chatDb.maxRowid(), true);
  }

  /** Saves the prompt first, so a reset that never finishes keeps recommending one. */
  resetStarted(): void {
    (this.state as History).recommended = true;
    this.resetting = true;
    this.options.logger.info(RESET_STARTED_LINE);
    this.save();
    this.publish();
  }

  /** With a target, the wipe succeeded and a fresh load starts with no prompt; without one, nothing changes. */
  resetEnded(target?: number): void {
    this.resetting = false;
    if (target === undefined) this.publish();
    else this.restart(target, false);
  }

  /** A row at or below the load's target is backlog, so it is not waited for. */
  inBacklog(rowid: number): boolean {
    const target = this.state?.target;
    return target !== undefined && rowid <= target;
  }

  /** The bridge confirmed rows up to this ROWID; reaching the target finishes the load. */
  advance(rowid: number): void {
    const state = this.state as History;
    state.rowid = rowid;
    this.finishIf(state.target !== undefined && rowid >= state.target);
  }

  /** A pass found nothing left to send after the watermark: a load in progress finishes. */
  caughtUp(): void {
    if (this.state?.target !== undefined) this.finishIf(true);
  }

  save(): void {
    const { rowid, target, recommended } = this.state as History;
    writeJsonFile(this.path(), { baseUrl: this.options.bridgeUrl.href, rowid, changedAt: this.options.changedAt(), target, resetRecommended: recommended });
  }

  // Saves and publishes whether or not the load finished.
  private finishIf(done: boolean): void {
    const state = this.state as History;
    if (done && state.target !== undefined) {
      this.options.logger.info(loadFinishedLine(state.target, Date.now() - this.loadStartedAtMs));
      state.target = undefined;
    }
    this.save();
    this.publish();
  }

  // Passed on only when the line would change.
  private publish(): void {
    const view = this.view;
    const line = JSON.stringify(view);
    if (view === undefined || line === this.shownLine) return;
    this.shownLine = line;
    this.options.onCloudCopy?.(view);
  }

  private path(): string {
    return join(this.options.userDataDir, STATE_FILE);
  }
}
