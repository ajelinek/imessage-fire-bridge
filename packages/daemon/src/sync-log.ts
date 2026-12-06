// Message sync's log lines (F005-F007): sync.ts logs a call's line once the bridge confirms it and one counts line per
// pass; history-state.ts logs a load's or reset's transitions. Counts, ROWIDs, kinds and durations only: never text,
// handles, names, GUIDs or emoji.
import { isDocumentId } from '../../function/src/api-contract.js';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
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

/** A history load's start (F007): the ROWIDs it loads, from 0 up to its target. */
export function loadStartedLine(target: number): string {
  return `message sync history load started: rows 0-${target}`;
}

/** A history load resumed from the watermark file: the ROWIDs it loads, and the ROWID saved. */
export function loadResumedLine(target: number, fromRowid: number): string {
  return `message sync history load resumed: rows 0-${target} from row ${fromRowid}`;
}

/** A history load's finish: the ROWIDs it loaded, and how long it ran in this run. */
export function loadFinishedLine(target: number, durationMs: number): string {
  return `message sync history load finished: rows 0-${target} in ${durationMs}ms`;
}

/** The owner's reset starts (F007): its wipe calls follow, then a fresh load. */
export const RESET_STARTED_LINE = 'message sync reset started';

/** History moved backwards (F007 TS007): a reset is recommended, and a catch-up load starts. */
export const MOVED_BACK_LINE = 'message sync history moved back: reset recommended';

/** What a pass skipped, left out, cut or withheld so that nothing stalls sync, by kind (zero or absent: none). */
export type SyncCounts = Partial<Record<CountKind, number>>;
const COUNT_KINDS = ['unknownService', 'refusedMessageId', 'refusedChatId', 'noChatLink', 'tapbacksOverLimits', 'textWithheld', 'replyWithheld', 'handlesLeftOut', 'namesCut', 'participantsLeftOut'] as const;
type CountKind = (typeof COUNT_KINDS)[number];

/**
 * The linked messages a call covers but does not carry (sentRow gave none): left out for a Messages ID, or else a chat
 * GUID, the bridge would refuse; any other is on no service the cloud copy stores.
 */
export function unsentCounts(linked: LinkedRow[], sent: SentRow[]): SyncCounts {
  const refusedMessageId = linked.filter(({ guid }) => !isDocumentId(guid)).length;
  const refusedChatId = linked.filter(({ guid, chatGuid }) => isDocumentId(guid) && !isDocumentId(chatGuid)).length;
  return { refusedMessageId, refusedChatId, unknownService: linked.length - refusedMessageId - refusedChatId - sent.length };
}

/** The messages sent with their text, or the message they answer (F006), withheld as null. */
export function withheldCounts(rows: Pick<SentRow, 'textWithheld' | 'replyWithheld'>[]): SyncCounts {
  return { textWithheld: rows.filter((row) => row.textWithheld).length, replyWithheld: rows.filter((row) => row.replyWithheld).length };
}

/** The handles and participants left out, and names cut, to the bridge's limits (Q1). */
export function trimmedCounts(trims: RowTrims[]): SyncCounts {
  const sum = (kind: 'handles' | 'names' | 'participants'): number => trims.reduce((total, rowTrims) => total + rowTrims[kind], 0);
  return { handlesLeftOut: sum('handles'), namesCut: sum('names'), participantsLeftOut: sum('participants') };
}

/** Adds these counts into the pass's total. */
export function addCounts(total: SyncCounts, counts: SyncCounts): void {
  for (const kind of COUNT_KINDS) total[kind] = (total[kind] ?? 0) + (counts[kind] ?? 0);
}

/** A pass's one counts line, from its confirmed calls (none when every count is zero). */
export function countsLine(counts: SyncCounts): string | undefined {
  const nonzero = COUNT_KINDS.filter((kind) => (counts[kind] ?? 0) > 0);
  return nonzero.length === 0 ? undefined : `message sync pass counts: ${nonzero.map((kind) => `${kind}=${counts[kind]}`).join(' ')}`;
}

/** A ROWID range, as "rows 12-15". */
export function rowsOf({ firstRowid, lastRowid }: RowRange): string {
  return `rows ${firstRowid}-${lastRowid}`;
}
