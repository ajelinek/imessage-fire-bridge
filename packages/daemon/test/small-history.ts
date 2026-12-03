// F007 round 2 fixture: "a small history of <n> texts" (TS009-TS019), written into the fixture chat.db before the app
// first links, in place of history-support's 1,200-row fixture history: n texts from and to "+15551234567" in its
// one-to-one iMessage chat, a minute apart up to now, every row with its chat link unless the scenario says otherwise.
// Written through history-support's HistoryWriter, which keeps the cloud copy they should give; each text can be given
// its own text or Messages ID, an inline reply naming an earlier text, or no chat link (skipped by a load, so not
// expected stored). With renames first (TS013), the texts are in the group "Hiking Crew" instead, after that many group
// renames (system rows the app sends nothing for); one text can be put in a group whose chat GUID the bridge would
// refuse (not expected stored). Also the deletion of the newest texts written (TS009, TS017), and
// round 2's check that a rebuild's wipe calls all came before its first push call (TS012, TS014). Kept apart from
// history-support.ts, which is near its size limit.
import { expect } from 'vitest';
import { GROUP_MEMBER, JANE, MINUTE_MS } from './support.js';
import { HIKING_CREW, linkedWithHistory, type FixtureHistory, type HistoryText, type HistoryWriter, type WrittenHistory } from './history-support.js';
import type { BridgeApp } from '../src/app.js';
import type { MessageSyncPaths } from '../src/sync.js';
import { isWipeCall, PUSH_PROCEDURE, type RecordedLinkedApp, type SyncCall, type SyncCallRecord } from './sync-call-record.js';
import type { FixtureChat, FixtureMessages, WrittenMessage } from './sync-support.js';

/** F007 specs header: the sync call timeout (F005's 60 seconds) shortened to 5 seconds for TS012 and TS018. */
export const ROUND_2_CALL_TIMEOUT_MS = 5_000;

/**
 * What a scenario changes about the nth text of a small history (1 for the first), given the texts written before it
 * (e.g. { chatLink: false }, { guid }, or { inlineReplyTo: before[k] }); nothing unless it says so.
 */
export type SmallHistoryText = (nth: number, before: WrittenMessage[]) => Partial<HistoryText>;
/**
 * "A small history of <n> texts": n, and what the scenario changes about each text; with `renamesFirst` (TS013), the
 * group "Hiking Crew" whose first rows are that many renames (each to its own name) holds the texts; with
 * `refusedChat` (F007 feature review), its nth text is in a group of Jane and GROUP_MEMBER with this chat identifier
 * instead (one whose chat GUID the bridge would refuse), so it is not expected stored.
 */
export type SmallHistoryOf = { texts: number; each?: SmallHistoryText; renamesFirst?: number; refusedChat?: { nth: number; identifier: string } };
/**
 * A small history as written: the fixture history's chats and expected messages, every text in the order written, and
 * the group's renames before them (none unless asked for).
 */
export type SmallHistory = FixtureHistory & { written: WrittenMessage[]; renames: WrittenMessage[] };

/**
 * Writes a small history of `texts` texts in one transaction into Jane's chat (or the renamed group, after its renames):
 * text n reads "Small history text <n>", every other one from the owner, sent a minute after the one before, with what
 * `each` changes about it.
 */
function writeSmallHistory(history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat, { texts, each = () => ({}), renamesFirst, refusedChat }: SmallHistoryOf): SmallHistory {
  const chat = renamesFirst === undefined ? jane : fixture.groupChat([JANE, GROUP_MEMBER], 'iMessage', HIKING_CREW);
  const refused = refusedChat && fixture.groupChat([JANE, GROUP_MEMBER], 'iMessage', '', refusedChat.identifier);
  const firstSentAtMs = Date.now() - (texts + 1) * MINUTE_MS;
  const { renames, written } = fixture.transaction(() => {
    const renamed = Array.from({ length: renamesFirst ?? 0 }, () => fixture.rename(chat, GROUP_MEMBER, HIKING_CREW));
    const rows: WrittenMessage[] = [];
    for (let nth = 1; nth <= texts; nth += 1) {
      const text: HistoryText = { text: `Small history text ${nth}`, fromMe: nth % 2 === 0, sentAtMs: firstSentAtMs + nth * MINUTE_MS };
      rows.push(refused !== undefined && nth === refusedChat?.nth ? fixture.write(refused, text) : history.text(chat, { ...text, ...each(nth, rows) }));
    }
    return { renames: renamed, written: rows };
  });
  return { chats: [chat], messages: history.texts, written, renames };
}

/**
 * The newest `count` texts the writer wrote are deleted from the Mac's Messages database in one transaction (their rows
 * and chat links go; its message sequence value is left as is), through the writer, so they are no longer expected.
 * Gives the deleted texts.
 */
export function deleteNewestTexts(history: HistoryWriter, fixture: FixtureMessages, count: number): WrittenMessage[] {
  const newest = history.texts.slice(-count);
  fixture.transaction(() => newest.forEach((text) => history.delete(text)));
  return newest;
}

/** All of the rebuild's wipe calls (these calls, from when Rebuild was chosen) came before its first push call. */
export function expectWipesBeforePushes(calls: SyncCall[]): void {
  const firstPush = calls.findIndex(({ procedure }) => procedure === PUSH_PROCEDURE);
  expect(firstPush).toBeGreaterThan(0);
  expect(calls.slice(firstPush).filter(isWipeCall)).toEqual([]);
}

/**
 * Runs the steps with the Mac's Messages database holding this small history, written before the app first links, and
 * the app linked as history-support's linkedWithHistory has it.
 */
export function linkedWithSmallHistory<Extra extends object>(
  smallHistory: SmallHistoryOf,
  steps: (linked: RecordedLinkedApp, setup: WrittenHistory<SmallHistory> & Extra) => Promise<void>,
  alsoBeforeLink: (app: BridgeApp, syncCalls: SyncCallRecord) => Extra | Promise<Extra>,
  messageSync: Partial<MessageSyncPaths> = {},
): Promise<void> {
  return linkedWithHistory((history, fixture, jane) => writeSmallHistory(history, fixture, jane, smallHistory), steps, messageSync, alsoBeforeLink);
}
