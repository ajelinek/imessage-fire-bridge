// Changes to messages already sent (F006: edits, unsends, and delivered and read receipts), found and sent after each sync pass's new rows (sync.ts).
// Each scan reads the real message rows at or below the watermark whose change time is after the change cursor less a
// 24-hour overlap, in change-time order (ties by ROWID), and sends each one linked to a chat on a stored service as an
// update of its current state, in calls of at most 200 rows and a body of at most 1 MiB; a row whose state the bridge
// already confirmed in this process (sent as an update, or inserted with it) is not sent again. The change cursor is
// the newest change time the bridge has confirmed, never above the Mac's clock: it moves only once a call is confirmed,
// and its calls run in order, so it never passes a change still pending. It lives in sync.ts's watermark file. Nothing
// here logs.
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedMessage, SyncedUpdate } from '../../function/src/router.js';
import type { ChangePosition, ChangedRow, ChatDb } from './chat-db.js';
import type { RowRange } from './sync-log.js';
import { isLinked, sentRow, syncedUpdate, updatesInput } from './sync-payload.js';

/**
 * One call of a change scan: what it pushes (its updates, and the lowest and highest ROWIDs of their rows; none when
 * every row it read is confirmed already, or skipped), where it read up to (its newest change), and whether more
 * changed rows may follow.
 */
export type ChangeCall = { push: { input: PushMessagesInput & { updates: SyncedUpdate[] }; range: RowRange } | undefined; position: ChangePosition; more: boolean };
/**
 * The state of a stored message an update carries, or an insert stored it with (an insert's editedAt, deliveredAt and
 * readAt may be null).
 */
type MessageState = Omit<SyncedUpdate, 'messageGuid' | 'editedAt' | 'deliveredAt' | 'readAt'> & Partial<Pick<SyncedMessage, 'editedAt' | 'deliveredAt' | 'readAt'>>;

// How far below the change cursor each scan starts, for changes stamped late or by another device's clock.
const OVERLAP_MS = 24 * 60 * 60 * 1_000;

/** The change cursor, and the state the bridge confirmed for each message in this process (memory only). */
export class ChangeScan {
  private cursorMs: number | undefined;
  private readonly confirmed = new Map<string, string>();

  /** The newest change time the bridge has confirmed; undefined until sync has started. */
  get cursor(): number | undefined {
    return this.cursorMs;
  }

  /** Sets where the cursor starts (the saved one, or chat.db's newest change time, or now), never above now. */
  startAt(changedAt: number): void {
    this.cursorMs = Math.min(changedAt, Date.now());
  }

  /** Where a scan starts: the cursor (now before it is set), less the overlap. */
  start(): ChangePosition {
    return { changedAt: (this.cursorMs ?? Date.now()) - OVERLAP_MS, rowid: 0 };
  }

  /**
   * The next call of a scan, for the rows at or below the watermark changed after this position; undefined when there
   * are none. A call cut short at the body limit covers the rows up to its last update; the rest are read next.
   */
  next(chatDb: ChatDb, watermark: number, after: ChangePosition): ChangeCall | undefined {
    const rows = chatDb.changedRows(after, watermark, MAX_MESSAGES_PER_CALL);
    const last = rows.at(-1);
    if (last === undefined) return undefined;
    const changes = rows.flatMap((row) => this.changeOf(row) ?? []);
    const input = changes.length > 0 ? updatesInput(changes.map(({ update }) => update)) : undefined;
    const lastSent = input && input.updates.length < changes.length ? changes[input.updates.length - 1]?.row : undefined;
    const { changedAt, rowid } = lastSent ?? last;
    const push = input && { input, range: rangeOf(changes.slice(0, input.updates.length).map(({ row }) => row.rowid)) };
    return { push, position: { changedAt, rowid }, more: lastSent !== undefined || rows.length === MAX_MESSAGES_PER_CALL };
  }

  /**
   * The bridge confirmed this call: its updates' states are confirmed, and the cursor moves up to its newest change,
   * never above now. Whether the cursor moved.
   */
  confirm({ push, position }: ChangeCall): boolean {
    for (const update of push?.input.updates ?? []) this.confirmed.set(update.messageGuid, stateOf(update));
    const cursor = Math.max(this.cursorMs ?? 0, Math.min(position.changedAt, Date.now()));
    if (cursor === this.cursorMs) return false;
    this.cursorMs = cursor;
    return true;
  }

  /** The bridge confirmed these inserted messages: each one's state as inserted is confirmed. */
  inserted(messages: SyncedMessage[]): void {
    for (const message of messages) this.confirmed.set(message.messageGuid, stateOf(message));
  }

  // The update for this row, with the row; none for a row never stored (no chat link, or no stored service) or one whose
  // state the bridge has confirmed.
  private changeOf(row: ChangedRow): { row: ChangedRow; update: SyncedUpdate } | undefined {
    const sent = isLinked(row) ? sentRow(row) : undefined;
    if (sent === undefined) return undefined;
    const update = syncedUpdate(sent);
    return this.confirmed.get(update.messageGuid) === stateOf(update) ? undefined : { row, update };
  }
}

// The lowest and highest of these ROWIDs (a scan reads its rows in change-time order, not ROWID order).
function rangeOf(rowids: number[]): RowRange {
  return { firstRowid: Math.min(...rowids), lastRowid: Math.max(...rowids) };
}

// A message's state as one comparable value.
function stateOf({ text = null, isOtp = false, editedAt = null, retractedAt, deliveredAt = null, readAt = null }: MessageState): string {
  return JSON.stringify([text, isOtp, editedAt, retractedAt ?? null, deliveredAt, readAt]);
}
