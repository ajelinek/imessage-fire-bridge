// Changes to already-synced messages (edits, unsends, delivered and read receipts), scanned after each pass's new rows
// from the change cursor less an overlap. The cursor moves only once a call is confirmed and never above the Mac's
// clock, so it never passes a pending change. Nothing here logs.
import { MAX_MESSAGES_PER_CALL } from '../../function/src/api-contract.js';
import type { PushMessagesInput, SyncedUpdate } from '../../function/src/router.js';
import type { ChangePosition, ChatDb, ChatDbRow } from './chat-db.js';
import { withheldCounts, type RowRange, type SyncCounts } from './sync-log.js';
import { isLinked, type SentRow, sentRow, syncedUpdate, updatesInput } from './sync-payload.js';

/** One call of a change scan; `push` is undefined when every row it read was already confirmed or skipped. */
export type ChangeCall = {
  push: (RowRange & { input: PushMessagesInput & { updates: SyncedUpdate[] }; changedAts: number[]; counts: SyncCounts }) | undefined;
  position: ChangePosition;
  more: boolean;
};

// How far below the change cursor each scan starts, for changes stamped late or by another device's clock.
const OVERLAP_MS = 24 * 60 * 60 * 1_000;

/**
 * The change cursor, and each message's state the bridge confirmed in this process (memory only), so it is not resent.
 * An entry is dropped once the cursor's overlap moves past its change time, since no scan reaches that row again.
 */
export class ChangeScan {
  private cursorMs: number | undefined;
  private readonly confirmed = new Map<string, { state: string; changedAt: number }>();

  /** The newest change time the bridge has confirmed; undefined until sync has started. */
  get cursor(): number | undefined {
    return this.cursorMs;
  }

  /** Never above now. */
  startAt(changedAt: number): void {
    this.cursorMs = Math.min(changedAt, Date.now());
  }

  /** Where a scan starts: the cursor (now before it is set), less the overlap. */
  start(): ChangePosition {
    return { changedAt: (this.cursorMs ?? Date.now()) - OVERLAP_MS, rowid: 0 };
  }

  /** A call cut short at the body limit covers the rows up to its last update; the rest are read next. */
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

  /** The bridge confirmed this call: remember its states and move the cursor (never above now). Whether it moved. */
  confirm({ push, position }: ChangeCall): boolean {
    push?.input.updates.forEach((update, index) => this.remember(update, push.changedAts[index] ?? 0));
    const cursor = Math.max(this.cursorMs ?? 0, Math.min(position.changedAt, Date.now()));
    if (cursor === this.cursorMs) return false;
    this.cursorMs = cursor;
    for (const [guid, { changedAt }] of this.confirmed) if (changedAt < cursor - OVERLAP_MS) this.confirmed.delete(guid);
    return true;
  }

  /** The bridge confirmed these inserted messages, so their states as inserted need no update. */
  inserted(rows: SentRow[]): void {
    for (const row of rows) this.remember(syncedUpdate(row), row.changedAt);
  }

  /** A reset empties the cloud copy, so no confirmed state is kept. */
  forgetConfirmed(): void {
    this.confirmed.clear();
  }

  // A row with no change time is skipped: a scan never reaches it until its state changes.
  private remember(update: SyncedUpdate, changedAt: number): void {
    if (changedAt > 0) this.confirmed.set(update.messageGuid, { state: stateOf(update), changedAt });
  }

  // None for a row never stored (no chat link, no stored service, or a refused Messages ID) or one already confirmed.
  private changeOf(row: ChatDbRow): Change | undefined {
    const sent = isLinked(row) ? sentRow(row) : undefined;
    if (sent === undefined) return undefined;
    const update = syncedUpdate(sent);
    return this.confirmed.get(update.messageGuid)?.state === stateOf(update) ? undefined : { row, sent, update };
  }
}

type Change = { row: ChatDbRow; sent: SentRow; update: SyncedUpdate };

// The leading changes that fit the body limit. An update carries no reply link, so no reply is counted as withheld.
function pushOf(changes: Change[]): ChangeCall['push'] {
  if (changes.length === 0) return undefined;
  const input = updatesInput(changes.map(({ update }) => update));
  const pushed = changes.slice(0, input.updates.length);
  const rows = pushed.map(({ row }) => row);
  const counts = withheldCounts(pushed.map(({ sent }) => ({ ...sent, replyWithheld: false })));
  return { ...rangeOf(rows.map((row) => row.rowid)), input, changedAts: rows.map((row) => row.changedAt), counts };
}

// Min and max, since a scan reads rows in change-time order, not ROWID order.
function rangeOf(rowids: number[]): RowRange {
  return { firstRowid: Math.min(...rowids), lastRowid: Math.max(...rowids) };
}

function stateOf({ text, isOtp, editedAt, retractedAt, deliveredAt, readAt }: SyncedUpdate): string {
  return JSON.stringify([text, isOtp, editedAt ?? null, retractedAt ?? null, deliveredAt ?? null, readAt ?? null]);
}
