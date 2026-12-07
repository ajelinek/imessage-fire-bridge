// "A small history of <n> texts" written into the fixture chat.db before the app first links, in place of
// history-support's 1,200-row history; also deleting the newest texts and checking a reset wipes before it pushes.
import { expect } from 'vitest';
import { GROUP_MEMBER, JANE, MINUTE_MS } from './support.js';
import { linkedWithHistory, type FixtureHistory, type HistoryText, type HistoryWriter, type WrittenHistory } from './history-support.js';
import type { BridgeApp } from '../src/app.js';
import type { MessageSyncPaths } from '../src/sync.js';
import { isWipeCall, PUSH_PROCEDURE, type RecordedLinkedApp, type SyncCall, type SyncCallRecord } from './sync-call-record.js';
import type { FixtureChat, FixtureMessages, WrittenMessage } from './sync-support.js';

/**
 * What a scenario changes about the nth text of a small history (1 for the first), given the texts written before it
 * (e.g. { chatLink: false }, { guid }, or { inlineReplyTo: before[k] }); nothing unless it says so.
 */
export type SmallHistoryText = (nth: number, before: WrittenMessage[]) => Partial<HistoryText>;
/**
 * "A small history of <n> texts": n, and what the scenario changes about each text; with `refusedChat`, its
 * nth text is in a group of Jane and GROUP_MEMBER with this chat identifier instead (one whose chat GUID
 * the bridge would refuse), so it is not expected stored.
 */
export type SmallHistoryOf = { texts: number; each?: SmallHistoryText; refusedChat?: { nth: number; identifier: string } };
/** A small history as written: the fixture history's chats and expected messages, and every text in the order written. */
export type SmallHistory = FixtureHistory & { written: WrittenMessage[] };

/**
 * Writes a small history of `texts` texts in one transaction into Jane's chat: text n reads "Small history text <n>",
 * every other one from the owner, sent a minute after the one before, with what `each` changes about it.
 */
function writeSmallHistory(history: HistoryWriter, fixture: FixtureMessages, jane: FixtureChat, { texts, each = () => ({}), refusedChat }: SmallHistoryOf): SmallHistory {
  const refused = refusedChat && fixture.groupChat([JANE, GROUP_MEMBER], 'iMessage', '', refusedChat.identifier);
  const firstSentAtMs = Date.now() - (texts + 1) * MINUTE_MS;
  const written = fixture.transaction(() => {
    const rows: WrittenMessage[] = [];
    for (let nth = 1; nth <= texts; nth += 1) {
      const text: HistoryText = { text: `Small history text ${nth}`, fromMe: nth % 2 === 0, sentAtMs: firstSentAtMs + nth * MINUTE_MS };
      rows.push(refused !== undefined && nth === refusedChat?.nth ? fixture.write(refused, text) : history.text(jane, { ...text, ...each(nth, rows) }));
    }
    return rows;
  });
  return { chats: [jane], messages: history.texts, written };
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

/** The reset's calls (from when Reset was chosen): more than one wipe call, all of them before its first push call. */
export function expectWipesBeforePushes(calls: SyncCall[]): void {
  const firstPush = calls.findIndex(({ procedure }) => procedure === PUSH_PROCEDURE);
  expect(firstPush).toBeGreaterThan(1);
  expect(calls.slice(0, firstPush).every(isWipeCall)).toBe(true);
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
