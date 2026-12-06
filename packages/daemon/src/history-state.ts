// Message sync's history state per bridge (F007): the watermark file (message-sync.json in the app's data folder) is
// read and written only here. It holds the bridge, the last ROWID the bridge confirmed, the change cursor (F006), a
// history load's target while one runs (every load starts at ROWID 0), and whether a reset is recommended; plus the
// cloud-copy view the menu shows, passed on only when it changes. Log lines are sync-log.ts's content-free ones.
import { join } from 'node:path';
import type { ChatDb } from './chat-db.js';
import { readJsonFile, safeInteger, writeJsonFile } from './json-file.js';
import type { Logger } from './logger.js';
import { loadFinishedLine, loadResumedLine, loadStartedLine, MOVED_BACK_LINE, RESET_STARTED_LINE } from './sync-log.js';

/** What the menu's cloud-copy line shows: a load's whole percent, a reset's wipe, or up to date; and the reset prompt. */
export type CloudCopyView = ({ kind: 'loading'; percent: number } | { kind: 'resetting' | 'upToDate' }) & { resetRecommended?: true };
/** The watermark, the target of the load in progress (none when idle), and whether a reset is recommended. */
type History = { rowid: number; target: number | undefined; recommended: boolean };
/** This bridge's saved state: its history, with the change cursor. */
export type SavedHistory = History & { changedAt: number };
export type HistoryStateOptions = {
  userDataDir: string;
  /** The bridge the state belongs to. */
  bridgeUrl: URL;
  /** The change cursor, saved with the watermark (F006). */
  changedAt: () => number | undefined;
  /** Each change to the cloud-copy line the menu shows. */
  onCloudCopy?: (view: CloudCopyView) => void;
  logger: Pick<Logger, 'info'>;
};

const STATE_FILE = 'message-sync.json';
// A load shows at most this percent until it finishes.
const MAX_LOADING_PERCENT = 99;

export class HistoryState {
  // Undefined until the state is known.
  private state: History | undefined;
  // Whether a reset's wipe runs (memory only: a crash midway leaves only the saved prompt).
  private resetting = false;
  private shownLine: string | undefined;
  // When the load in progress started or was resumed in this run, for the duration its finish logs.
  private loadStartedAtMs = Date.now();

  constructor(private readonly options: HistoryStateOptions) {}

  /** The last ROWID the bridge confirmed; undefined until the state is known. */
  get watermark(): number | undefined {
    return this.state?.rowid;
  }

  /** What the menu's cloud-copy line shows; undefined until the state is known. */
  get view(): CloudCopyView | undefined {
    if (this.state === undefined) return undefined;
    const { rowid, target, recommended } = this.state;
    const percent = target === undefined || target <= 0 ? undefined : Math.min(Math.floor((rowid / target) * 100), MAX_LOADING_PERCENT);
    const line: CloudCopyView = this.resetting ? { kind: 'resetting' } : percent === undefined ? { kind: 'upToDate' } : { kind: 'loading', percent };
    return recommended ? { ...line, resetRecommended: true } : line;
  }

  /** This bridge's saved state; none for a missing or unreadable file, or another bridge's. */
  saved(): SavedHistory | undefined {
    const saved = readJsonFile(this.path());
    const [rowid, changedAt, target] = [saved?.['rowid'], saved?.['changedAt'], saved?.['target']].map(safeInteger);
    if (saved?.['baseUrl'] !== this.options.bridgeUrl.href || rowid === undefined || changedAt === undefined) return undefined;
    return { rowid, changedAt, target, recommended: saved['resetRecommended'] === true };
  }

  /** Sync goes on from this saved state (a load in progress is logged as resumed). Returns the watermark. */
  resume({ rowid, target, recommended }: SavedHistory): number {
    this.state = { rowid, target, recommended };
    if (target !== undefined) this.options.logger.info(loadResumedLine(target, rowid));
    this.loadStartedAtMs = Date.now();
    this.publish();
    return rowid;
  }

  /** One write starts a load from ROWID 0 up to this target (chat.db's highest ROWID now); done at once when it is 0. */
  restart(target: number, recommended: boolean): void {
    this.state = { rowid: 0, target, recommended };
    this.options.logger.info(loadStartedLine(target));
    this.loadStartedAtMs = Date.now();
    this.advance(0);
  }

  /**
   * History moved backwards (F007 TS007): chat.db's highest ROWID ever issued is below the watermark (a restored
   * backup). A catch-up load from 0 starts and a reset is recommended; nothing is deleted, so sync never stalls.
   */
  checkMoved(chatDb: Pick<ChatDb, 'sequence' | 'maxRowid'>): void {
    const sequence = chatDb.sequence();
    if (this.state === undefined || this.resetting || sequence === undefined || sequence >= this.state.rowid) return;
    this.options.logger.info(MOVED_BACK_LINE);
    this.restart(chatDb.maxRowid(), true);
  }

  /** A reset's wipe starts; the prompt is saved first, so a reset that never finishes keeps recommending one. */
  resetStarted(): void {
    (this.state as History).recommended = true;
    this.resetting = true;
    this.options.logger.info(RESET_STARTED_LINE);
    this.save();
    this.publish();
  }

  /** The reset's wipe ended: emptied, a fresh load up to this target with no prompt; else (none) nothing changes. */
  resetEnded(target?: number): void {
    this.resetting = false;
    if (target === undefined) this.publish();
    else this.restart(target, false);
  }

  /** Whether this ROWID is in the load's backlog (at or below its target), so a row there is not waited for. */
  inBacklog(rowid: number): boolean {
    const target = this.state?.target;
    return target !== undefined && rowid <= target;
  }

  /** The bridge confirmed the rows up to this ROWID: the watermark passes them (finishing a load at its target), saved. */
  advance(rowid: number): void {
    const state = this.state as History;
    state.rowid = rowid;
    this.finishIf(state.target !== undefined && rowid >= state.target);
  }

  /** A pass found nothing left to send after the watermark: a load in progress finishes. */
  caughtUp(): void {
    if (this.state?.target !== undefined) this.finishIf(true);
  }

  /** Saves the state with the change cursor as it is now. */
  save(): void {
    const { rowid, target, recommended } = this.state as History;
    writeJsonFile(this.path(), { baseUrl: this.options.bridgeUrl.href, rowid, changedAt: this.options.changedAt(), target, resetRecommended: recommended });
  }

  // Ends the load when it is done; saves either way, and shows the change.
  private finishIf(done: boolean): void {
    const state = this.state as History;
    if (done && state.target !== undefined) {
      this.options.logger.info(loadFinishedLine(state.target, Date.now() - this.loadStartedAtMs));
      state.target = undefined;
    }
    this.save();
    this.publish();
  }

  // The cloud-copy line, passed on only when it would change.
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
