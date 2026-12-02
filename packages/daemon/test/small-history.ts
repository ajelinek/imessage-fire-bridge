// F007 round 2 fixture: "a small history of <n> texts" (TS009-TS019), written into the fixture chat.db before the app
// first links, in place of history-support's 1,200-row fixture history: n texts from and to "+15551234567" in its
// one-to-one iMessage chat, a minute apart up to now, every row with its chat link unless the scenario says otherwise.
// Written through history-support's HistoryWriter, which keeps the cloud copy they should give; each text can be given
// its own text or Messages ID, an inline reply naming an earlier text, or no chat link (skipped by a load, so not
// expected stored). Kept apart from history-support.ts, which is near its size limit.
import { MINUTE_MS } from './support.js';
import { linkedWithHistory, type FixtureHistory, type HistoryText, type HistoryWriter, type WrittenHistory } from './history-support.js';
import type { BridgeApp } from '../src/app.js';
import type { MessageSyncPaths } from '../src/sync.js';
import type { RecordedLinkedApp, SyncCallRecord } from './sync-call-record.js';
import type { FixtureChat, FixtureMessages, WrittenMessage } from './sync-support.js';

/**
 * What a scenario changes about the nth text of a small history (1 for the first), given the texts written before it
 * (e.g. { chatLink: false }, { guid }, or { inlineReplyTo: before[k] }); nothing unless it says so.
 */
export type SmallHistoryText = (nth: number, before: WrittenMessage[]) => Partial<HistoryText>;
/** "A small history of <n> texts": n, and what the scenario changes about each text. */
export type SmallHistoryOf = { texts: number; each?: SmallHistoryText };
/** A small history as written: the fixture history's chats and expected messages, and every text in the order written. */
export type SmallHistory = FixtureHistory & { written: WrittenMessage[] };

/**
 * Writes a small history of `texts` texts in one transaction into Jane's chat: text n reads "Small history text <n>",
 * every other one from the owner, sent a minute after the one before, with what `each` changes about it.
 */
export function writeSmallHistory(history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat, { texts, each = () => ({}) }: SmallHistoryOf): SmallHistory {
  const firstSentAtMs = Date.now() - (texts + 1) * MINUTE_MS;
  const written = fixture.transaction(() => {
    const rows: WrittenMessage[] = [];
    for (let nth = 1; nth <= texts; nth += 1) {
      const text: HistoryText = { text: `Small history text ${nth}`, fromMe: nth % 2 === 0, sentAtMs: firstSentAtMs + nth * MINUTE_MS };
      rows.push(history.text(jane, { ...text, ...each(nth, rows) }));
    }
    return rows;
  });
  return { chats: [jane], messages: history.texts, written };
}

/**
 * Runs the steps with the Mac's Messages database holding this small history, written before the app first links, and
 * the app linked as history-support's linkedWithHistory has it.
 */
export function linkedWithSmallHistory<Extra extends object>(
  smallHistory: SmallHistoryOf,
  steps: (linked: RecordedLinkedApp, setup: WrittenHistory<SmallHistory> & Extra) => Promise<void>,
  alsoBeforeLink: (app: BridgeApp, syncCalls: SyncCallRecord) => Extra,
  messageSync: Partial<MessageSyncPaths> = {},
): Promise<void> {
  return linkedWithHistory((history, fixture, jane) => writeSmallHistory(history, fixture, jane, smallHistory), steps, messageSync, alsoBeforeLink);
}
