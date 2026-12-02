// Message sync's history state per bridge (F007), split from sync.ts: the watermark file (message-sync.json in the app's
// data folder) is read and written only here, with a tmp+rename write. It holds the bridge it belongs to, the last
// ROWID the bridge confirmed, the change cursor (F006), and while a history load runs, the load's kind and its start
// and target ROWIDs; and when the last load finished. With no watermark for this bridge (no file, an unreadable one, or
// another bridge's), sync starts a fresh load: from ROWID 0 up to chat.db's highest ROWID then (its target), done at
// once when chat.db has no rows. A file from F005 or F006 (no load and no finish time: history never loaded) starts an
// upgrade load the same way, keeping its change cursor. A load's kind is saved with it, so a resumed load keeps it. A
// load finishes when the watermark reaches its target or a pass finds nothing left to send, in the write that saves its
// finish time. Also the cloud-copy line the menu shows (the load's percent, or up to date), passed on only when it
// changes. Its fields are ROWIDs and times only, and nothing here logs.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the menu's cloud-copy line shows (F007): a history load's whole percent while one runs, else up to date. */
export type CloudCopyView = { kind: 'loading'; percent: number } | { kind: 'upToDate' };
/**
 * A history load: its kind (fresh: no watermark for this bridge; upgrade: a file from F005 or F006), the ROWID it
 * started after and the one it runs up to.
 */
type HistoryLoad = { kind: LoadKind; start: number; target: number };
type LoadKind = (typeof LOAD_KINDS)[number];
/** The watermark, the load in progress (none when idle) and when the last load finished. */
type History = { rowid: number; load: HistoryLoad | undefined; finishedAt: number | undefined };
/** This bridge's saved state: its history, with the change cursor (none in a file from F005). */
export type SavedHistory = History & { changedAt: number | undefined };
export type HistoryStateOptions = {
  userDataDir: string;
  /** The bridge the state belongs to. */
  bridgeUrl: URL;
  /** The change cursor, saved with the watermark (F006). */
  changedAt: () => number | undefined;
  /** Each change to the cloud-copy line the menu shows. */
  onCloudCopy?: (view: CloudCopyView) => void;
};

const STATE_FILE = 'message-sync.json';
const LOAD_KINDS = ['fresh', 'upgrade'] as const;
// A load shows at most this percent until it finishes.
const MAX_LOADING_PERCENT = 99;

export class HistoryState {
  // The watermark, load and finish time; undefined until the state is known.
  private state: History | undefined;
  private shownLine: string | undefined;

  constructor(private readonly options: HistoryStateOptions) {}

  /** The last ROWID the bridge confirmed; undefined until the state is known. */
  get watermark(): number | undefined {
    return this.state?.rowid;
  }

  /** What the menu's cloud-copy line shows; undefined until the state is known. */
  get view(): CloudCopyView | undefined {
    if (this.state === undefined) return undefined;
    const { rowid, load } = this.state;
    // A load whose target is at or below its start is done (F007 overview), so it never divides by zero.
    if (load === undefined || load.target <= load.start) return { kind: 'upToDate' };
    const percent = Math.floor(((rowid - load.start) / (load.target - load.start)) * 100);
    return { kind: 'loading', percent: Math.min(Math.max(percent, 0), MAX_LOADING_PERCENT) };
  }

  /** This bridge's saved state; none for a missing or unreadable file, or another bridge's. */
  saved(): SavedHistory | undefined {
    try {
      const saved = JSON.parse(readFileSync(this.path(), 'utf8')) as Record<string, unknown>;
      const [rowid, start, target] = [saved['rowid'], saved['loadStart'], saved['target']].map(safeInteger);
      if (saved['baseUrl'] !== this.options.bridgeUrl.href || rowid === undefined) return undefined;
      const kind = LOAD_KINDS.find((known) => known === saved['loadKind']);
      const load = kind !== undefined && start !== undefined && target !== undefined ? { kind, start, target } : undefined;
      return { rowid, changedAt: safeInteger(saved['changedAt']), load, finishedAt: safeInteger(saved['lastFinishedAt']) };
    } catch {
      return undefined;
    }
  }

  /** Sync goes on from this saved state as it was read. Returns the watermark. */
  resume(saved: SavedHistory): number {
    this.state = { rowid: saved.rowid, load: saved.load, finishedAt: saved.finishedAt };
    this.publish();
    return saved.rowid;
  }

  /**
   * Sync starts from this saved state, or loads history from ROWID 0 up to this target (chat.db's highest ROWID now):
   * a fresh load with none for this bridge, an upgrade load for a file from F005 or F006; saved at once. Returns the
   * watermark.
   */
  begin(saved: SavedHistory | undefined, target: number): number {
    const kind: LoadKind = saved === undefined ? 'fresh' : 'upgrade';
    const loads = saved === undefined || neverLoaded(saved);
    const { rowid, load, finishedAt } = loads ? { rowid: 0, load: { kind, start: 0, target }, finishedAt: undefined } : saved;
    this.state = { rowid, load, finishedAt };
    this.advance(rowid);
    return rowid;
  }

  /** Whether this ROWID is in the load's backlog (at or below its target), so a row there with no chat link is not waited for. */
  inBacklog(rowid: number): boolean {
    const load = this.state?.load;
    return load !== undefined && rowid <= load.target;
  }

  /** The bridge confirmed the rows up to this ROWID: the watermark passes them (finishing a load at its target), saved. */
  advance(rowid: number): void {
    const state = this.state as History;
    state.rowid = rowid;
    this.finishIf(state.load !== undefined && rowid >= state.load.target);
  }

  /** A pass found nothing left to send after the watermark: a load in progress finishes. */
  caughtUp(): void {
    if (this.state?.load !== undefined) this.finishIf(true);
  }

  /** Saves the state with the change cursor as it is now. */
  save(): void {
    const { rowid, load, finishedAt } = this.state as History;
    const fields = { baseUrl: this.options.bridgeUrl.href, rowid, changedAt: this.options.changedAt(), loadKind: load?.kind, loadStart: load?.start, target: load?.target, lastFinishedAt: finishedAt };
    const path = this.path();
    writeFileSync(`${path}.tmp`, JSON.stringify(fields));
    renameSync(`${path}.tmp`, path);
  }

  // Ends the load when it is done, in the write that saves its finish time; saves either way, and shows the change.
  private finishIf(done: boolean): void {
    const state = this.state as History;
    if (done) {
      state.load = undefined;
      state.finishedAt = Date.now();
    }
    this.save();
    this.publish();
  }

  // The cloud-copy line, passed on only when its text would change (a whole percent, or the load's end).
  private publish(): void {
    const view = this.view;
    const line = view?.kind === 'loading' ? `loading ${view.percent}` : view?.kind;
    if (view === undefined || line === this.shownLine) return;
    this.shownLine = line;
    this.options.onCloudCopy?.(view);
  }

  private path(): string {
    return join(this.options.userDataDir, STATE_FILE);
  }
}

/** Whether this saved state is from F005 or F006: no load in progress and none finished, so history was never loaded. */
export function neverLoaded({ load, finishedAt }: SavedHistory): boolean {
  return load === undefined && finishedAt === undefined;
}

function safeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? (value as number) : undefined;
}
