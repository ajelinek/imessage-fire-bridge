// Message sync's log lines. Privacy: counts, ROWIDs, kinds and durations only; never text, handles, names, GUIDs or
// emoji.
import { isDocumentId } from '../../function/src/api-contract.js';
import type { PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import type { LinkedRow, RowTrims, SentRow } from './sync-payload.js';

export type RowRange = { firstRowid: number; lastRowid: number };

/** Each carried count appears only when nonzero; dropped appears when nonzero or the call carried updates or reactions. */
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

export function wipedLine({ deleted, done }: WipeResult, durationMs: number): string {
  return `message sync wiped: deleted=${deleted} done=${done} in ${durationMs}ms`;
}

export function loadStartedLine(target: number): string {
  return `message sync history load started: rows 0-${target}`;
}

/** A history load resumed from the watermark file. */
export function loadResumedLine(target: number, fromRowid: number): string {
  return `message sync history load resumed: rows 0-${target} from row ${fromRowid}`;
}

/** durationMs counts only this run, not time before a resume. */
export function loadFinishedLine(target: number, durationMs: number): string {
  return `message sync history load finished: rows 0-${target} in ${durationMs}ms`;
}

/** The owner's reset starts: its wipe calls follow, then a fresh load. */
export const RESET_STARTED_LINE = 'message sync reset started';

/** History moved backwards: a reset is recommended, and a catch-up load starts. */
export const MOVED_BACK_LINE = 'message sync history moved back: reset recommended';

/** What a pass skipped, left out, cut or withheld so that nothing stalls sync, by kind (zero or absent: none). */
export type SyncCounts = Partial<Record<CountKind, number>>;
const COUNT_KINDS = ['unknownService', 'refusedMessageId', 'refusedChatId', 'noChatLink', 'tapbacksOverLimits', 'textWithheld', 'replyWithheld', 'handlesLeftOut', 'namesCut', 'participantsLeftOut'] as const;
type CountKind = (typeof COUNT_KINDS)[number];

/** Linked messages a call does not carry: refused for their message ID, else their chat GUID, else an unknown service. */
export function unsentCounts(linked: LinkedRow[], sent: SentRow[]): SyncCounts {
  const refusedMessageId = linked.filter(({ guid }) => !isDocumentId(guid)).length;
  const refusedChatId = linked.filter(({ guid, chatGuid }) => isDocumentId(guid) && !isDocumentId(chatGuid)).length;
  return { refusedMessageId, refusedChatId, unknownService: linked.length - refusedMessageId - refusedChatId - sent.length };
}

/** The messages sent with their text, or the message they answer, withheld as null. */
export function withheldCounts(rows: Pick<SentRow, 'textWithheld' | 'replyWithheld'>[]): SyncCounts {
  return { textWithheld: rows.filter((row) => row.textWithheld).length, replyWithheld: rows.filter((row) => row.replyWithheld).length };
}

/** The handles and participants left out, and names cut, to the bridge's limits. */
export function trimmedCounts(trims: RowTrims[]): SyncCounts {
  const sum = (kind: 'handles' | 'names' | 'participants'): number => trims.reduce((total, rowTrims) => total + rowTrims[kind], 0);
  return { handlesLeftOut: sum('handles'), namesCut: sum('names'), participantsLeftOut: sum('participants') };
}

export function addCounts(total: SyncCounts, counts: SyncCounts): void {
  for (const kind of COUNT_KINDS) total[kind] = (total[kind] ?? 0) + (counts[kind] ?? 0);
}

/** A pass's one counts line, from its confirmed calls (none when every count is zero). */
export function countsLine(counts: SyncCounts): string | undefined {
  const nonzero = COUNT_KINDS.filter((kind) => (counts[kind] ?? 0) > 0);
  return nonzero.length === 0 ? undefined : `message sync pass counts: ${nonzero.map((kind) => `${kind}=${counts[kind]}`).join(' ')}`;
}

/** As "rows 12-15". */
export function rowsOf({ firstRowid, lastRowid }: RowRange): string {
  return `rows ${firstRowid}-${lastRowid}`;
}
