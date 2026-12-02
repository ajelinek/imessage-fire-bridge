// Message sync's history state per bridge (F007), split from sync.ts: the watermark file (message-sync.json in the app's
// data folder) is read and written only here, with a tmp+rename write. It holds the bridge it belongs to, the last
// ROWID the bridge confirmed, the change cursor (F006), and while a history load runs, the load's kind and its start
// and target ROWIDs; and when the last load finished. With no watermark for this bridge (no file, an unreadable one, or
// another bridge's), sync starts a fresh load: from ROWID 0 up to chat.db's highest ROWID then (its target), done at
// once when chat.db has no rows. A file from F005 or F006 (no load and no finish time: history never loaded) starts an
// upgrade load the same way, keeping its change cursor. A load's kind is saved with it, so a resumed load keeps it. A
// load finishes when the watermark reaches its target or a pass finds nothing left to send, in the write that saves its
// finish time. A rebuild (F007 TS004) starts in one write that saves its phase (wiping), the watermark 0 and a reload
// up to chat.db's highest ROWID; once the bridge's wipe calls have emptied the cloud copy, its phase is reloading, and
// it finishes as any load does, clearing its phase. Also the cloud-copy line the menu shows (a load's percent, a
// rebuild's phase with the documents its wipe removed in this run or the reload's percent, a rebuild resumed from the
// file as unfinished until its first wipe or push call of this run is confirmed (TS005), or up to date), passed on
// only when it changes; and whether the rebuild schedule says a rebuild is due, from when the last load finished (TS006).
// Its fields are ROWIDs, times and counts only, and nothing here logs.
import { join } from 'node:path';
import { readJsonFile, writeJsonFile } from './json-file.js';

/**
 * What the menu's cloud-copy line shows (F007): a history load's whole percent while one runs; while a rebuild runs,
 * unfinished when it was resumed from the file and no wipe or push call of this run is confirmed yet, else its wipe with
 * the documents removed in this run (undefined until a wipe call of this run is confirmed), or its reload's whole
 * percent; else up to date.
 */
export type CloudCopyView =
  | { kind: 'loading' | 'reloading'; percent: number }
  | { kind: 'removing'; removed: number | undefined }
  | { kind: 'unfinished' | 'upToDate' };
/**
 * A history load: its kind (fresh: no watermark for this bridge; upgrade: a file from F005 or F006; reload: a
 * rebuild's), the ROWID it started after and the one it runs up to.
 */
type HistoryLoad = { kind: LoadKind; start: number; target: number };
type LoadKind = (typeof LOAD_KINDS)[number];
/** A rebuild's phase: wiping while the cloud copy's documents are being deleted, then reloading. */
type RebuildPhase = (typeof REBUILD_PHASES)[number];
/** The watermark, the load in progress (none when idle), a rebuild's phase (none unless one runs) and when the last load finished. */
type History = { rowid: number; load: HistoryLoad | undefined; phase: RebuildPhase | undefined; finishedAt: number | undefined };
/** What one wipe call deleted, and whether the cloud copy is empty now. */
export type WipeAnswer = { deleted: number; done: boolean };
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
  /** The time the app reads as now, saved as a load's finish time (F007); Date.now when omitted. */
  now?: () => number;
};
/** Whether the rebuild schedule says a rebuild is due, given when the last load or rebuild finished (none yet: undefined). */
export type RebuildDue = (lastFinishedAt: number | undefined) => boolean;

const STATE_FILE = 'message-sync.json';
const LOAD_KINDS = ['fresh', 'upgrade', 'reload'] as const;
const REBUILD_PHASES = ['wiping', 'reloading'] as const;
// A load shows at most this percent until it finishes.
const MAX_LOADING_PERCENT = 99;

export class HistoryState {
  // The watermark, load and finish time; undefined until the state is known.
  private state: History | undefined;
  private shownLine: string | undefined;
  // The documents the rebuild's wipe calls removed in this run (memory only); undefined until one is confirmed.
  private removed: number | undefined;
  // Whether this run resumed a rebuild from the file and has had no wipe or push call confirmed since (memory only).
  private unfinished = false;

  constructor(private readonly options: HistoryStateOptions) {}

  /** The last ROWID the bridge confirmed; undefined until the state is known. */
  get watermark(): number | undefined {
    return this.state?.rowid;
  }

  /** Whether a rebuild runs (its wipe or its reload). */
  get rebuilding(): boolean {
    return this.state?.phase !== undefined;
  }

  /** Whether a rebuild's wipe is pending: no row is sent until the bridge's wipe calls have emptied the cloud copy. */
  get wiping(): boolean {
    return this.state?.phase === 'wiping';
  }

  /** Whether this schedule says a rebuild is due (F007 TS006): never while one runs, or before the state is known. */
  rebuildDue(isDue: RebuildDue | undefined): boolean {
    const state = this.state;
    return state !== undefined && state.phase === undefined && isDue?.(state.finishedAt) === true;
  }

  /** What the menu's cloud-copy line shows; undefined until the state is known. */
  get view(): CloudCopyView | undefined {
    if (this.state === undefined) return undefined;
    const { rowid, load, phase } = this.state;
    if (this.unfinished) return { kind: 'unfinished' };
    if (phase === 'wiping') return { kind: 'removing', removed: this.removed };
    // A load whose target is at or below its start is done (F007 overview), so it never divides by zero.
    if (load === undefined || load.target <= load.start) return { kind: 'upToDate' };
    const percent = Math.floor(((rowid - load.start) / (load.target - load.start)) * 100);
    return { kind: phase ?? 'loading', percent: Math.min(Math.max(percent, 0), MAX_LOADING_PERCENT) };
  }

  /** This bridge's saved state; none for a missing or unreadable file, or another bridge's. */
  saved(): SavedHistory | undefined {
    const saved = readJsonFile(this.path());
    const [rowid, start, target] = [saved?.['rowid'], saved?.['loadStart'], saved?.['target']].map(safeInteger);
    if (saved?.['baseUrl'] !== this.options.bridgeUrl.href || rowid === undefined) return undefined;
    const kind = LOAD_KINDS.find((known) => known === saved['loadKind']);
    const load = kind !== undefined && start !== undefined && target !== undefined ? { kind, start, target } : undefined;
    const phase = load && REBUILD_PHASES.find((known) => known === saved['rebuildPhase']);
    return { rowid, changedAt: safeInteger(saved['changedAt']), load, phase, finishedAt: safeInteger(saved['lastFinishedAt']) };
  }

  /** Sync goes on from this saved state as it was read. Returns the watermark. */
  resume(saved: SavedHistory): number {
    this.state = { rowid: saved.rowid, load: saved.load, phase: saved.phase, finishedAt: saved.finishedAt };
    this.unfinished = saved.phase !== undefined;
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
    const { rowid, load, phase, finishedAt } = loads ? { rowid: 0, load: { kind, start: 0, target }, phase: undefined, finishedAt: undefined } : saved;
    this.state = { rowid, load, phase, finishedAt };
    this.advance(rowid);
    return rowid;
  }

  /**
   * Starts a rebuild, unless one runs (whether it started is returned): one write saves its wiping phase, the watermark
   * 0 and a reload from 0 up to this target (chat.db's highest ROWID now), replacing any load in progress. The state
   * must be known.
   */
  rebuild(target: number): boolean {
    const state = this.state as History;
    if (state.phase !== undefined) return false;
    // F007 TS007 clears the saved rebuild-recommended flag in this same write.
    Object.assign(state, { rowid: 0, load: { kind: 'reload', start: 0, target }, phase: 'wiping' });
    this.removed = undefined;
    this.save();
    this.publish();
    return true;
  }

  /**
   * The bridge confirmed a wipe call: its documents count as removed in this run, and once the cloud copy is empty, the
   * rebuild reloads (saved).
   */
  wiped({ deleted, done }: WipeAnswer): void {
    this.removed = (this.removed ?? 0) + deleted;
    this.unfinished = false;
    this.publish();
    if (!done) return;
    (this.state as History).phase = 'reloading';
    this.save();
    this.publish();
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
    const { rowid, load, phase, finishedAt } = this.state as History;
    const loadFields = { loadKind: load?.kind, loadStart: load?.start, target: load?.target, rebuildPhase: phase };
    writeJsonFile(this.path(), { baseUrl: this.options.bridgeUrl.href, rowid, changedAt: this.options.changedAt(), ...loadFields, lastFinishedAt: finishedAt });
  }

  // Ends the load (and a rebuild's reload) when it is done, in the write that saves its finish time; saves either way,
  // and shows the change (a resumed rebuild no longer shows as unfinished).
  private finishIf(done: boolean): void {
    const state = this.state as History;
    this.unfinished = false;
    if (done) Object.assign(state, { load: undefined, phase: undefined, finishedAt: (this.options.now ?? Date.now)() });
    this.save();
    this.publish();
  }

  // The cloud-copy line, passed on only when its text would change (a whole percent, a removed count, a phase, or the
  // load's end).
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

/** Whether this saved state is from F005 or F006: no load in progress and none finished, so history was never loaded. */
export function neverLoaded({ load, finishedAt }: SavedHistory): boolean {
  return load === undefined && finishedAt === undefined;
}

function safeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? (value as number) : undefined;
}
