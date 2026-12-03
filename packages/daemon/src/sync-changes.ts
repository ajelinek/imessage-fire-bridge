// Changes to messages already sent (F006: edits, unsends, and delivered and read receipts), found and sent after each
// sync pass's new rows (sync.ts). Each scan reads the real message rows at or below the watermark whose change time is
// after the change cursor less a 24-hour overlap, in change-time order (ties by ROWID), and sends each one linked to a
// chat on a stored service as an update of its current state, in calls of at most 200 rows and a body of at most 1 MiB;
// a row whose state the bridge already confirmed in this process (sent as an update, or inserted with it) is not sent
// again. The change cursor is the newest change time the bridge has confirmed, never above the Mac's clock: it moves
// only once a call is confirmed, and its calls run in order, so it never passes a change still pending. It lives in
// sync.ts's watermark file. Nothing here logs: each call's count lines are logged by sync.ts once it is confirmed.
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedUpdate } from '../../function/src/router.js';
import type { ChangePosition, ChatDb, ChatDbRow } from './chat-db.js';
import { withheldLines, type RowRange } from './sync-log.js';
import { isLinked, type SentRow, sentRow, syncedUpdate, updatesInput } from './sync-payload.js';

/**
 * One call of a change scan: what it pushes (its updates, each one's row change time in order, the lowest and highest
 * ROWIDs of their rows, and its count lines; none when every row it read is confirmed already, or skipped), where it
 * read up to (its newest change), and whether more changed rows may follow.
 */
export type ChangeCall = {
  push: (RowRange & { input: PushMessagesInput & { updates: SyncedUpdate[] }; changedAts: number[]; lines: string[] }) | undefined;
  position: ChangePosition;
  more: boolean;
};

// How far below the change cursor each scan starts, for changes stamped late or by another device's clock.
const OVERLAP_MS = 24 * 60 * 60 * 1_000;

/**
 * The change cursor, and the state the bridge confirmed for each message in this process (memory only), with its row's
 * change time in chat.db: a scan reaches a row again only while that time is within the overlap of the cursor, so an
 * older entry is dropped as the cursor moves past it.
 */
export class ChangeScan {
  private cursorMs: number | undefined;
  private readonly confirmed = new Map<string, { state: string; changedAt: number }>();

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
    const push = pushOf(changes);
    const lastSent = push && push.input.updates.length < changes.length ? changes[push.input.updates.length - 1]?.row : undefined;
    const { changedAt, rowid } = lastSent ?? last;
    return { push, position: { changedAt, rowid }, more: lastSent !== undefined || rows.length === MAX_MESSAGES_PER_CALL };
  }

  /**
   * The bridge confirmed this call: its updates' states are confirmed, and the cursor moves up to its newest change,
   * never above now. Whether the cursor moved.
   */
  confirm({ push, position }: ChangeCall): boolean {
    push?.input.updates.forEach((update, index) => this.remember(update, push.changedAts[index] ?? 0));
    const cursor = Math.max(this.cursorMs ?? 0, Math.min(position.changedAt, Date.now()));
    if (cursor === this.cursorMs) return false;
    this.cursorMs = cursor;
    for (const [guid, { changedAt }] of this.confirmed) if (changedAt < cursor - OVERLAP_MS) this.confirmed.delete(guid);
    return true;
  }

  /**
   * The bridge confirmed these inserted messages: each one's state as inserted is confirmed, unless its row has no
   * change time.
   */
  inserted(rows: SentRow[]): void {
    for (const row of rows) this.remember(syncedUpdate(row), row.changedAt);
  }

  /** A rebuild (F007) empties the cloud copy: no state the bridge confirmed is kept. */
  forgetConfirmed(): void {
    this.confirmed.clear();
  }

  // A message's confirmed state with its row's change time in chat.db, unless the row has none (a scan never reaches
  // such a row until its state changes).
  private remember(update: SyncedUpdate, changedAt: number): void {
    if (changedAt > 0) this.confirmed.set(update.messageGuid, { state: stateOf(update), changedAt });
  }

  // The update for this row, with the row as read and as sent; none for a row never stored (no chat link, no stored
  // service, or a Messages ID the bridge refuses (F007)) or one whose state the bridge has confirmed.
  private changeOf(row: ChatDbRow): Change | undefined {
    const sent = isLinked(row) ? sentRow(row) : undefined;
    if (sent === undefined) return undefined;
    const update = syncedUpdate(sent);
    return this.confirmed.get(update.messageGuid)?.state === stateOf(update) ? undefined : { row, sent, update };
  }
}

// A changed row, as read and as sent, and its update.
type Change = { row: ChatDbRow; sent: SentRow; update: SyncedUpdate };

// The call for the first of these changes, in order, whose body stays within the limit, with its count of the messages
// whose text is withheld (an update carries no reply link, so none is counted); none when there are no changes.
function pushOf(changes: Change[]): ChangeCall['push'] {
  if (changes.length === 0) return undefined;
  const input = updatesInput(changes.map(({ update }) => update));
  const pushed = changes.slice(0, input.updates.length);
  const rows = pushed.map(({ row }) => row);
  const lines = withheldLines(pushed.map(({ sent }) => ({ ...sent, replyWithheld: false })));
  return { ...rangeOf(rows.map((row) => row.rowid)), input, changedAts: rows.map((row) => row.changedAt), lines };
}

// The lowest and highest of these ROWIDs (a scan reads its rows in change-time order, not ROWID order).
function rangeOf(rowids: number[]): RowRange {
  return { firstRowid: Math.min(...rowids), lastRowid: Math.max(...rowids) };
}

// A message's state as one comparable value.
function stateOf({ text, isOtp, editedAt, retractedAt, deliveredAt, readAt }: SyncedUpdate): string {
  return JSON.stringify([text, isOtp, editedAt ?? null, retractedAt ?? null, deliveredAt ?? null, readAt ?? null]);
}
