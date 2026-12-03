// Message sync's log lines (F005-F007), built for sync.ts to log once the bridge has confirmed the call they belong
// to, never while a chunk that may be retried is read, and for history-state.ts to log at a history load's or rebuild's
// transitions (F007). They carry counts, ROWIDs, kinds, phases and durations only: never text, handles, names, GUIDs or
// emoji.
import { isDocumentId } from '../../function/src/api-contract.js';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import type { ChatDbRow } from './chat-db.js';
import type { LinkedRow, RowTrims, SentRow } from './sync-payload.js';

/** The first and last ROWIDs a call covers. */
export type RowRange = { firstRowid: number; lastRowid: number };

/**
 * A confirmed call's line: the ROWID range it covers, the messages, chats, updates and reactions it carried (each only
 * when it carried some), the items the bridge dropped (when it dropped any, or the call carried updates or reactions),
 * and how long it took.
 */
export function pushedLine(range: RowRange, input: PushMessagesInput, { dropped }: PushMessagesResult, durationMs: number): string {
  const [updates, reactions] = [input.updates?.length ?? 0, input.reactions?.length ?? 0];
  const carried: [string, number][] = [
    ['messages', input.messages.length],
    ['chats', input.chats.length],
    ['updates', updates],
    ['reactions', reactions],
  ];
  const counts = carried.filter(([, count]) => count > 0);
  if (dropped > 0 || updates + reactions > 0) counts.push(['dropped', dropped]);
  return `message sync pushed ${rowsOf(range)}: ${counts.map(([name, count]) => `${name}=${count}`).join(' ')} in ${durationMs}ms`;
}

/**
 * A confirmed wipe call's line (F007): the documents it deleted, whether the cloud copy is empty now, and how long it
 * took.
 */
export function wipedLine({ deleted, done }: WipeResult, durationMs: number): string {
  return `message sync wiped: deleted=${deleted} done=${done} in ${durationMs}ms`;
}

/** A history load's start (F007): its kind (fresh, upgrade, catchup or reload) and the ROWIDs it loads. */
export function loadStartedLine(kind: string, range: RowRange): string {
  return `message sync history load started: kind=${kind} ${rowsOf(range)}`;
}

/** A history load resumed from the watermark file (F007 TS019): its kind, the ROWIDs it loads, and the ROWID saved. */
export function loadResumedLine(kind: string, range: RowRange, fromRowid: number): string {
  return `message sync history load resumed: kind=${kind} ${rowsOf(range)} from row ${fromRowid}`;
}

/** A history load's finish: its kind, the ROWIDs it loaded, and how long it ran in this run. */
export function loadFinishedLine(kind: string, range: RowRange, durationMs: number): string {
  return `message sync history load finished: kind=${kind} ${rowsOf(range)} in ${durationMs}ms`;
}

/** A rebuild's start, in its removing phase. */
export const REBUILD_STARTED_LINE = 'message sync rebuild started: phase=removing';

/** A rebuild resumed from the watermark file in its removing phase (F007 TS019). */
export const REBUILD_RESUMED_LINE = 'message sync rebuild resumed: phase=removing';

/** A rebuild's removing phase is done: the documents its wipe calls deleted in this run, and how long it took in it. */
export function oldCopyRemovedLine(deleted: number, durationMs: number): string {
  return `message sync rebuild removed the old copy: deleted=${deleted} in ${durationMs}ms`;
}

/** History moved backwards (F007 TS007): a rebuild is recommended, and a catch-up load starts. */
export const MOVED_BACK_LINE = 'message sync history moved back: rebuild recommended';

/**
 * A message on no service the cloud copy stores, or a tapback the bridge would refuse, is skipped (the watermark still
 * passes it), so it never holds up later ones; they are counted (none: no line).
 */
export function skippedLines(count: number, why: string, range: RowRange, kind = 'message'): string[] {
  return count === 0 ? [] : [`message sync skipped ${counted(count, kind, `${kind}s`)} ${why} in ${rowsOf(range)}`];
}

/**
 * The linked messages a call covers but does not carry (sync-payload's sentRow gave none for them), so no kind stalls
 * sync and the watermark passes them all: one whose own Messages ID, or else its chat GUID, the bridge would refuse is
 * left out, counted by ROWID for each (F007); any other is on no service the cloud copy stores, skipped and counted
 * (none: no line).
 */
export function unsentLines(linked: LinkedRow[], sent: SentRow[], range: RowRange): string[] {
  const refusedIds: [LinkedRow[], string][] = [
    [linked.filter(({ guid }) => !isDocumentId(guid)), 'a Messages ID'],
    [linked.filter(({ guid, chatGuid }) => isDocumentId(guid) && !isDocumentId(chatGuid)), 'a chat ID'],
  ];
  const leftOut = refusedIds.flatMap(([refused, id]) => (refused.length === 0 ? [] : [`message sync left out ${counted(refused.length, 'message', 'messages')} with ${id} the bridge would refuse: rows ${rowidsOf(refused)}`]));
  const refusedCount = refusedIds.reduce((sum, [refused]) => sum + refused.length, 0);
  return [...skippedLines(linked.length - refusedCount - sent.length, 'with an unknown service', range), ...leftOut];
}

/**
 * A message still with no chat link past its wait is skipped (the watermark passes it), so it never stalls sync; it is
 * counted by ROWID (none: no line).
 */
export function unlinkedLines(rows: ChatDbRow[]): string[] {
  return rows.length === 0 ? [] : [`message sync skipped ${counted(rows.length, 'message', 'messages')} with no chat link: rows ${rowidsOf(rows)}`];
}

/**
 * A message whose text, or the message it answers (F006), is withheld is still sent (with it null), so it never stalls
 * sync; each is counted by ROWID.
 */
export function withheldLines(rows: SentRow[]): string[] {
  const withheld: [SentRow[], string, string][] = [
    [rows.filter((row) => row.textWithheld), 'message without its text', 'messages without their text'],
    [rows.filter((row) => row.replyWithheld), 'reply without the message it answers', 'replies without the messages they answer'],
  ];
  return withheld.flatMap(([withheldRows, one, many]) => (withheldRows.length === 0 ? [] : [`message sync stored ${counted(withheldRows.length, one, many)}: rows ${rowidsOf(withheldRows)}`]));
}

/**
 * A message whose sender's handle the bridge would refuse, a name over its limit, or a chat's participants beyond its
 * limits (Q1) are left out or cut, so the message never stalls sync; each kind is counted, with the ROWIDs of the
 * messages it was left out or cut for (none: no line).
 */
export function trimmedLines(trims: RowTrims[]): string[] {
  const kinds: [Exclude<keyof RowTrims, 'rowid'>, string, string, string][] = [
    ['handles', 'left out', 'handle', 'the bridge would refuse'],
    ['names', 'cut', 'name', "to the bridge's limit"],
    ['participants', 'left out', 'participant', 'the bridge would refuse'],
  ];
  return kinds.flatMap(([kind, done, one, why]) => {
    const trimmed = trims.filter((rowTrims) => rowTrims[kind] > 0);
    const count = trimmed.reduce((sum, rowTrims) => sum + rowTrims[kind], 0);
    return count === 0 ? [] : [`message sync ${done} ${counted(count, one, kind)} ${why}: rows ${rowidsOf(trimmed)}`];
  });
}

/** A ROWID range, as "rows 12-15". */
export function rowsOf({ firstRowid, lastRowid }: RowRange): string {
  return `rows ${firstRowid}-${lastRowid}`;
}

// ROWIDs, as "12, 14".
function rowidsOf(rows: { rowid: number }[]): string {
  return rows.map(({ rowid }) => rowid).join(', ');
}

// A count with its noun, as "1 message" or "3 messages".
function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
