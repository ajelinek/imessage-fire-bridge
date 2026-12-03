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
// file, or whose last call failed (TS012), as unfinished until its next confirmed wipe or push call, or its load's
// finish, in this run (TS005, TS013), or up to date), passed on only when it changes; and whether the rebuild schedule
// says a rebuild is due, from when the last load finished (TS006).
// History that moved backwards (TS007): each pass checks chat.db against the watermark (its message sequence below it,
// or the row at it now with another Messages ID than the one saved with it), and if so, one write saves the rebuild
// prompt, the watermark 0 and a catch-up load (nothing is deleted); a fresh load saves the ROWID it has attempted up to
// before each push call, and a first attempt (above it) that finds messages already stored sets a flag that the load's
// finish write turns into the prompt. A rebuild clears the prompt. Its fields are ROWIDs, times, counts and flags, with
// the Messages ID at the watermark (local state, like chat.db itself). It logs a load's start, resume (TS019) and
// finish, a rebuild's start, resume in its removing phase (TS019) and the end of its removing phase, and history
// moving back, with sync-log.ts's content-free lines (TS008).
import { join } from 'node:path';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import type { ChatDb } from './chat-db.js';
import { readJsonFile, safeInteger, writeJsonFile } from './json-file.js';
import type { Logger } from './logger.js';
import { loadFinishedLine, loadResumedLine, loadStartedLine, MOVED_BACK_LINE, oldCopyRemovedLine, REBUILD_RESUMED_LINE, REBUILD_STARTED_LINE, type RowRange } from './sync-log.js';

/**
 * What the menu's cloud-copy line shows (F007): a history load's whole percent while one runs; while a rebuild runs,
 * unfinished when it was resumed from the file or its last call failed (TS012), and no wipe or push call is confirmed
 * since and its load has not finished (TS013), else its wipe with the documents removed in this run (undefined until a
 * wipe call of this run is confirmed), or its reload's whole percent; else up to date.
 */
export type CloudCopyView = (
  | { kind: 'loading' | 'reloading'; percent: number }
  | { kind: 'removing'; removed: number | undefined }
  | { kind: 'unfinished' | 'upToDate' }
) & { rebuildRecommended?: true };
/**
 * A history load: its kind (fresh: no watermark for this bridge; upgrade: a file from F005 or F006; catchup: after
 * history moved backwards; reload: a rebuild's), the ROWID it started after and the one it runs up to; for a fresh load,
 * the ROWID its push calls were attempted up to, and whether a first attempt found messages already stored (TS007).
 */
type HistoryLoad = { kind: LoadKind; start: number; target: number; attemptedUpTo?: number; alreadyStored?: boolean };
type LoadKind = (typeof LOAD_KINDS)[number];
/** A rebuild's phase: wiping while the cloud copy's documents are being deleted, then reloading. */
type RebuildPhase = (typeof REBUILD_PHASES)[number];
/**
 * The watermark with the Messages ID of its row (none until a confirmed call saves it), the load in progress (none when
 * idle), a rebuild's phase (none unless one runs), when the last load finished, and whether a rebuild is recommended.
 */
type History = {
  rowid: number;
  watermarkId: string | undefined;
  load: HistoryLoad | undefined;
  phase: RebuildPhase | undefined;
  finishedAt: number | undefined;
  recommended: boolean;
};
/** What the moved-backwards check reads from chat.db. */
export type MovedReader = Pick<ChatDb, 'sequence' | 'guidAt' | 'maxRowid'>;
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
  /** Where a load's and a rebuild's transitions are logged (F007 TS008); none when omitted. */
  logger?: Pick<Logger, 'info'>;
};
/** Where a bridge's history state is saved: the app's data folder, and the bridge it belongs to. */
export type StatePlace = Pick<HistoryStateOptions, 'userDataDir' | 'bridgeUrl'>;
/**
 * Whether the rebuild schedule says a rebuild is due, given when the last load or rebuild finished (none yet:
 * undefined).
 */
export type RebuildDue = (lastFinishedAt: number | undefined) => boolean;

const STATE_FILE = 'message-sync.json';
const LOAD_KINDS = ['fresh', 'upgrade', 'catchup', 'reload'] as const;
const REBUILD_PHASES = ['wiping', 'reloading'] as const;
// A load shows at most this percent until it finishes.
const MAX_LOADING_PERCENT = 99;

export class HistoryState {
  // The watermark, load and finish time; undefined until the state is known.
  private state: History | undefined;
  private shownLine: string | undefined;
  // The documents the rebuild's wipe calls removed in this run (memory only); undefined until one is confirmed.
  private removed: number | undefined;
  // Whether this run resumed a rebuild from the file, or a rebuild's last call failed, and no wipe or push call has
  // been confirmed and its load has not finished since (memory only).
  private unfinished = false;
  // When the load or the rebuild's removing phase in progress started or was resumed in this run (memory only), for
  // the duration its end logs.
  private phaseStartedAtMs = Date.now();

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

  /** What the menu's cloud-copy line shows, and whether a rebuild is recommended; undefined until the state is known. */
  get view(): CloudCopyView | undefined {
    const line = this.line();
    return line && this.state?.recommended ? { ...line, rebuildRecommended: true } : line;
  }

  // What the menu's cloud-copy line shows; undefined until the state is known.
  private line(): CloudCopyView | undefined {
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
    return savedHistory(this.options);
  }

  /**
   * Sync goes on from this saved state as it was read; a load in progress is logged as resumed from the watermark, or a
   * rebuild still removing as resumed in that phase (TS019). Returns the watermark.
   */
  resume(saved: SavedHistory): number {
    const { rowid, watermarkId, load, phase, finishedAt, recommended } = saved;
    this.state = { rowid, watermarkId, load, phase, finishedAt, recommended };
    if (load !== undefined) this.options.logger?.info(phase === 'wiping' ? REBUILD_RESUMED_LINE : loadResumedLine(load.kind, rangeOf(load), rowid));
    this.unfinished = saved.phase !== undefined;
    this.phaseStartedAtMs = Date.now();
    this.publish();
    return saved.rowid;
  }

  /**
   * Sync starts from this saved state, or loads history from ROWID 0 up to this target (chat.db's highest ROWID now):
   * a fresh load with none for this bridge, an upgrade load for a file from F005 or F006; saved at once. Returns the
   * watermark.
   */
  begin(saved: SavedHistory | undefined, target: number): number {
    if (saved !== undefined && !neverLoaded(saved)) {
      const rowid = this.resume(saved);
      this.save();
      return rowid;
    }
    const kind: LoadKind = saved === undefined ? 'fresh' : 'upgrade';
    this.startLoad(kind, target, { phase: undefined, finishedAt: undefined, recommended: saved?.recommended ?? false });
    this.loadStarted();
    this.advance(0, undefined);
    return 0;
  }

  /**
   * Checks whether chat.db moved backwards from the watermark (F007 TS007): the highest ROWID it has issued (its message
   * sequence) is below it, or the row at it has another Messages ID than the one saved (a missing row, no sequence or
   * no saved Messages ID is no signal). If so, one write saves the rebuild prompt, the watermark 0 and a catch-up load
   * up to chat.db's highest ROWID now; nothing is deleted. Not checked before the state is known or while a rebuild runs.
   */
  checkMoved(chatDb: MovedReader): void {
    const state = this.state;
    if (state === undefined || state.phase !== undefined || !movedBackwards(state, chatDb)) return;
    this.startLoad('catchup', chatDb.maxRowid(), { phase: state.phase, finishedAt: state.finishedAt, recommended: true });
    this.options.logger?.info(MOVED_BACK_LINE);
    this.loadStarted();
    this.save();
    this.publish();
  }

  /**
   * Before a push call over these rows while a fresh load runs: saves the ROWID its calls were attempted up to, and
   * returns whether this is the call's first attempt (it starts above the ROWID saved before it); other loads' calls
   * are never judged (TS007).
   */
  attempt({ firstRowid, lastRowid }: { firstRowid: number; lastRowid: number }): boolean {
    const load = this.state?.load;
    if (load?.kind !== 'fresh') return false;
    const attempted = load.attemptedUpTo ?? 0;
    if (lastRowid <= attempted) return false;
    load.attemptedUpTo = lastRowid;
    this.save();
    return firstRowid > attempted;
  }

  /**
   * Starts a rebuild, unless one runs (whether it started is returned): one write saves its wiping phase, the watermark
   * 0 and a reload from 0 up to this target (chat.db's highest ROWID now), replacing any load in progress. The state
   * must be known.
   */
  rebuild(target: number): boolean {
    const state = this.state as History;
    if (state.phase !== undefined) return false;
    // The saved rebuild prompt clears in this same write (TS007).
    this.startLoad('reload', target, { phase: 'wiping', finishedAt: state.finishedAt, recommended: false });
    this.removed = undefined;
    this.options.logger?.info(REBUILD_STARTED_LINE);
    this.phaseStartedAtMs = Date.now();
    this.save();
    this.publish();
    return true;
  }

  /**
   * The bridge confirmed a wipe call: its documents count as removed in this run, and once the cloud copy is empty, the
   * rebuild reloads (saved).
   */
  wiped({ deleted, done }: WipeResult): void {
    this.removed = (this.removed ?? 0) + deleted;
    this.unfinished = false;
    this.publish();
    if (!done) return;
    (this.state as History).phase = 'reloading';
    this.options.logger?.info(oldCopyRemovedLine(this.removed, Date.now() - this.phaseStartedAtMs));
    this.loadStarted();
    this.save();
    this.publish();
  }

  /**
   * A wipe or push call failed or was abandoned and waits to retry: while a rebuild runs, it shows as unfinished until
   * the bridge confirms one of its calls (F007 TS012).
   */
  callFailed(): void {
    if (!this.rebuilding) return;
    this.unfinished = true;
    this.publish();
  }

  /**
   * Whether this ROWID is in the load's backlog (at or below its target), so a row there with no chat link is not
   * waited for.
   */
  inBacklog(rowid: number): boolean {
    const load = this.state?.load;
    return load !== undefined && rowid <= load.target;
  }

  /**
   * The bridge confirmed the rows up to this ROWID, whose row has this Messages ID: the watermark passes them (finishing
   * a load at its target), saved; with called, the bridge confirmed a push call over them (rows with nothing to send
   * need none), so a rebuild no longer shows as unfinished (TS013); with alreadyStored, a fresh load's first attempt
   * found messages already stored.
   */
  advance(rowid: number, watermarkId: string | undefined, { called = false, alreadyStored = false } = {}): void {
    const state = this.state as History;
    Object.assign(state, { rowid, watermarkId });
    if (called) this.unfinished = false;
    if (alreadyStored && state.load !== undefined) state.load.alreadyStored = true;
    this.finishIf(state.load !== undefined && rowid >= state.load.target);
  }

  /** A pass found nothing left to send after the watermark: a load in progress finishes. */
  caughtUp(): void {
    if (this.state?.load !== undefined) this.finishIf(true);
  }

  /** Saves the state with the change cursor as it is now. */
  save(): void {
    const { rowid, watermarkId, load, phase, finishedAt, recommended } = this.state as History;
    const loadFields = { loadKind: load?.kind, loadStart: load?.start, target: load?.target, attemptedUpTo: load?.attemptedUpTo, alreadyStored: load?.alreadyStored, rebuildPhase: phase };
    const watermark = { rowid, watermarkMessagesId: watermarkId, changedAt: this.options.changedAt() };
    writeJsonFile(statePath(this.options), { baseUrl: this.options.bridgeUrl.href, ...watermark, ...loadFields, lastFinishedAt: finishedAt, rebuildRecommended: recommended });
  }

  // Ends the load (and a rebuild's reload) when it is done, in the write that saves its finish time, which also turns a
  // fresh load's already-stored flag into the rebuild prompt (and a finished rebuild no longer shows as unfinished);
  // saves either way, and shows the change.
  private finishIf(done: boolean): void {
    const state = this.state as History;
    const { load } = state;
    const recommended = state.recommended || load?.alreadyStored === true;
    if (done) this.unfinished = false;
    if (done) Object.assign(state, { load: undefined, phase: undefined, finishedAt: (this.options.now ?? Date.now)(), recommended });
    if (done && load !== undefined) this.options.logger?.info(loadFinishedLine(load.kind, rangeOf(load), Date.now() - this.phaseStartedAtMs));
    this.save();
    this.publish();
  }

  // The state of a load from ROWID 0 up to this target, with these other fields; not yet logged or timed.
  private startLoad(kind: LoadKind, target: number, extra: Pick<History, 'phase' | 'finishedAt' | 'recommended'>): void {
    this.state = { rowid: 0, watermarkId: undefined, load: { kind, start: 0, target }, ...extra };
  }

  // The load now in progress starts: logged with its kind and ROWIDs, and timed from now.
  private loadStarted(): void {
    const { load } = this.state as History;
    if (load !== undefined) this.options.logger?.info(loadStartedLine(load.kind, rangeOf(load)));
    this.phaseStartedAtMs = Date.now();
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
}

/**
 * This bridge's saved state in this data folder, also read while no sync runs (TS014: a rebuild unfinished outside
 * Linked); none for a missing or unreadable file, or another bridge's.
 */
export function savedHistory(where: StatePlace): SavedHistory | undefined {
  const saved = readJsonFile(statePath(where));
  const rowid = safeInteger(saved?.['rowid']);
  if (saved?.['baseUrl'] !== where.bridgeUrl.href || rowid === undefined) return undefined;
  const load = savedLoad(saved);
  const phase = load && REBUILD_PHASES.find((known) => known === saved['rebuildPhase']);
  const watermarkId = typeof saved['watermarkMessagesId'] === 'string' ? saved['watermarkMessagesId'] : undefined;
  const [changedAt, finishedAt] = [saved['changedAt'], saved['lastFinishedAt']].map(safeInteger);
  return { rowid, watermarkId, changedAt, load, phase, finishedAt, recommended: saved['rebuildRecommended'] === true };
}

/** Whether this saved state is from F005 or F006: no load in progress and none finished, so history was never loaded. */
export function neverLoaded({ load, finishedAt }: SavedHistory): boolean {
  return load === undefined && finishedAt === undefined;
}

/**
 * Whether the bridge stored fewer of this push call's messages than it carried: the others were already in the cloud
 * copy (TS007).
 */
export function storedFewer(input: PushMessagesInput | undefined, answer: PushMessagesResult | undefined): boolean {
  return (answer?.stored ?? 0) < (input?.messages.length ?? 0);
}

// The watermark file in the app's data folder.
function statePath({ userDataDir }: StatePlace): string {
  return join(userDataDir, STATE_FILE);
}

// The saved load in progress: its kind, start and target, with a fresh load's attempted-up-to ROWID and already-stored
// flag; none when any of the three is missing.
function savedLoad(saved: Record<string, unknown>): HistoryLoad | undefined {
  const [start, target, attemptedUpTo] = [saved['loadStart'], saved['target'], saved['attemptedUpTo']].map(safeInteger);
  const kind = LOAD_KINDS.find((known) => known === saved['loadKind']);
  if (kind === undefined || start === undefined || target === undefined) return undefined;
  return { kind, start, target, ...(attemptedUpTo === undefined ? {} : { attemptedUpTo }), ...(saved['alreadyStored'] === true ? { alreadyStored: true } : {}) };
}

// Whether chat.db moved backwards from this watermark: its message sequence is below it, or the row at it has another
// Messages ID than the one saved.
function movedBackwards({ rowid, watermarkId }: History, chatDb: MovedReader): boolean {
  const sequence = chatDb.sequence();
  if (sequence !== undefined && sequence < rowid) return true;
  const id = watermarkId === undefined ? undefined : chatDb.guidAt(rowid);
  return id !== undefined && id !== watermarkId;
}

// The ROWIDs a load runs over: after its start, up to its target.
function rangeOf({ start, target }: HistoryLoad): RowRange {
  return { firstRowid: start, lastRowid: target };
}
