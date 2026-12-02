// F007 TSM005: a history load and a rebuild keep the logs and answers to counts. The Mac is a fixture whose Messages
// database holds 250 texts in a group chat made of sentinels (its name, chat GUID, members' handles and their Contacts
// names, the texts and their Messages IDs), written through a HistoryWriter before the app first links (sync-call-record's
// TSM004 setup, whose stand-in records each sync call and its answer); the owner then rebuilds the cloud copy from the
// menu (the alert stand-in choosing Rebuild). The app's log, the bridge's emulator log and every recorded answer are
// searched for any part of any sentinel (a run of SENTINEL_RUN of its characters), as F005's and F006's privacy specs do.
import { expect, test, vi } from 'vitest';
import { HistoryWriter, wipedCountsLogged } from './history-support.js';
import { runsFoundIn, sentinel, SENTINEL_RUN } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  chooseFromMenu,
  cloudCopyLineShown,
  LOG_WAIT_MS,
  REBUILD_ITEM,
  recordShown,
  registeredClientId,
  remainingBudgetMs,
  type MacFixture,
} from './support.js';
import { ANSWERED_STATUS, pushedLines, total, WIPE_PROCEDURE, withRecordedLinkedApp, type SyncCall } from './sync-call-record.js';

// From the link, the menu shows the cloud copy up to date within this long; from choosing Rebuild, within this long.
const LOAD_BUDGET_MS = 30_000;
const REBUILD_BUDGET_MS = 60_000;
// Linking, the load's budget, the rebuild's budget and the checks after them, with room to spare.
const TEST_TIMEOUT_MS = 180_000;
// The sentinel history (F007 specs TS008): this many texts in one group chat, a minute apart, the newest a minute
// before the history is written; every so many kept only in attributedBody.
const TEXTS = 250;
const ATTRIBUTED_BODY_EVERY = 10;
const MINUTE_MS = 60 * 1_000;
// The rebuild removes every text and the group chat.
const REMOVED = TEXTS + 1;
const UP_TO_DATE = 'Cloud copy up to date';
const REBUILDING = 'Rebuilding:';

/** The sentinel history as written before the link: its writer, every sentinel planted, and when the link started. */
type SentinelHistory = { history: HistoryWriter; secrets: string[]; linkedFromMs: number };

test(
  'a history load and a rebuild of a sentinel history leave no text, handle, name, GUID or Messages ID in either log, and the wipe answers with counts only @TS008 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    const logOffset = await bridgeLogSize();
    let written: SentinelHistory | undefined;
    await withRecordedLinkedApp(
      async ({ launched: { app, logs }, keychain, syncCalls, alerts }) => {
        const { history, secrets, linkedFromMs } = written as SentinelHistory;
        // Then within 30 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's Messages
        // database.
        await vi.waitFor(() => expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE), { timeout: remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS), interval: 50 });
        await history.expectCloudCopyMatches();
        // (The texts are chat.db's only rows, so its highest ROWID is their count.)
        const target = TEXTS;
        await loggedLoad(logs, 'fresh', target);

        // When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
        const shown = recordShown(app, cloudCopyLineShown);
        const logsBefore = logs.length;
        const callsBefore = syncCalls.calls.length;
        const rebuilding = chooseFromMenu(app, REBUILD_ITEM);
        await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
        const chosenAtMs = Date.now();
        alerts.choose('Rebuild');
        await rebuilding;
        // Then within 60 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's Messages
        // database.
        await vi.waitFor(
          () => {
            const rebuildShownAt = shown.findIndex((line) => line?.startsWith(REBUILDING));
            expect([rebuildShownAt >= 0, shown.slice(rebuildShownAt + 1)]).toEqual([true, expect.arrayContaining([UP_TO_DATE])]);
          },
          { timeout: remainingBudgetMs(chosenAtMs, REBUILD_BUDGET_MS), interval: 50 },
        );
        await history.expectCloudCopyMatches();

        // And the app's log holds lines for the load and the rebuild that carry counts, ROWID ranges, phases and
        // durations.
        const wipes = syncCalls.calls.slice(callsBefore).filter(({ procedure }) => procedure === WIPE_PROCEDURE);
        await loggedRebuild(logs.slice(logsBefore), target, wipes);

        // And the bridge's log holds a "sync wiped: messages=<n> chats=<n> client=<the app's client ID>" line for each
        // wipe call.
        const clientId = await registeredClientId(keychain);
        const logged = await wipedCountsLogged(logOffset, clientId, wipes.length);
        expect(logged.reduce((sum, count) => sum + count, 0)).toBe(REMOVED);

        // And each answer to the app's wipe calls, as the test stand-in records it, holds only the count deleted and
        // whether it is done.
        for (const { status, answer } of wipes) {
          expect([status, JSON.parse(answer ?? '{}')]).toStrictEqual([ANSWERED_STATUS, { result: { data: { deleted: expect.any(Number), done: expect.any(Boolean) } } }]);
        }

        // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
        const bridgeLog = await bridgeLogLinesWithin(logOffset, (lines) => lines.join('\n'));
        const answers = syncCalls.calls.map(({ answer }) => answer ?? '').join('\n');
        for (const searched of [logs.join('\n'), bridgeLog, answers]) expect(runsFoundIn(searched, secrets, SENTINEL_RUN)).toEqual([]);
      },
      {},
      {},
      // And the Mac's Messages database holds 250 texts in a group chat whose name, chat GUID, members' handles and
      // Contacts names, texts and Messages IDs are sentinels.
      // When the owner links the app to the bridge.
      (mac) => {
        written = writeSentinelHistory(mac);
      },
    );
  },
);

/**
 * Writes the sentinel history: two members, each with a Contacts card whose first and last names are sentinels and
 * whose handle is a sentinel email address, in a group chat whose name and chat identifier are sentinels; then TEXTS
 * sentinel texts from them in turn, each with a sentinel Messages ID. Gives the writer and every sentinel planted.
 */
function writeSentinelHistory({ messages, contacts }: MacFixture): SentinelHistory {
  const secrets: string[] = [];
  const planted = (value: string): string => {
    secrets.push(value);
    return value;
  };
  const members = [0, 1].map(() => {
    const handle = `${planted(sentinel().toLowerCase())}@example.com`;
    const [first, last] = [planted(sentinel()), planted(sentinel())];
    contacts.addCard({ first, last, emails: [handle] });
    return { handle, name: `${first} ${last}` };
  });
  const groupName = planted(sentinel());
  const group = messages.groupChat(members.map(({ handle }) => handle), 'iMessage', groupName, `chat${planted(sentinel())}`);
  const history = new HistoryWriter(messages, { groupName, contactNames: new Map(members.map(({ handle, name }) => [handle, name])) });
  const newestAtMs = Date.now() - MINUTE_MS;
  messages.transaction(() => {
    for (let index = 0; index < TEXTS; index += 1) {
      history.text(group, {
        text: planted(sentinel()),
        guid: planted(sentinel()),
        from: members[index % members.length]?.handle,
        attributedBodyOnly: index % ATTRIBUTED_BODY_EVERY === 0,
        sentAtMs: newestAtMs - (TEXTS - 1 - index) * MINUTE_MS,
      });
    }
  });
  return { history, secrets, linkedFromMs: Date.now() };
}

/**
 * The app's lines for a history load of this kind from ROWID 0 up to this target: a started line with its kind and
 * ROWID range, the pushed lines with their counts, ROWID ranges and durations, carrying every text, and a finished
 * line with its kind, ROWID range and duration.
 */
async function loggedLoad(logs: string[], kind: string, target: number): Promise<void> {
  const range = `rows 0-${target}`;
  const finishedLine = new RegExp(`^message sync history load finished: kind=${kind} ${range} in \\d+ms$`);
  await vi.waitFor(
    () => {
      const started = logs.indexOf(`message sync history load started: kind=${kind} ${range}`);
      const finished = logs.findIndex((line, index) => index > started && finishedLine.test(line));
      expect([started >= 0, finished > started]).toEqual([true, true]);
      const pushed = pushedLines(logs.slice(started, finished));
      expect([total(pushed.map(({ counts }) => counts), 'messages'), pushed.at(-1)?.last]).toEqual([TEXTS, target]);
    },
    { timeout: LOG_WAIT_MS },
  );
}

/**
 * The app's lines for the rebuild: a started line naming its removing phase, a wiped line with its counts and duration
 * for each wipe call, a removed line with the documents deleted and how long removing took, then the reload's load
 * lines (as loggedLoad has them).
 */
async function loggedRebuild(logs: string[], target: number, wipes: SyncCall[]): Promise<void> {
  const wipedLine = /^message sync wiped: deleted=\d+ done=(true|false) in \d+ms$/;
  const removedLine = new RegExp(`^message sync rebuild removed the old copy: deleted=${REMOVED} in \\d+ms$`);
  await vi.waitFor(
    () => {
      const started = logs.indexOf('message sync rebuild started: phase=removing');
      const removed = logs.findIndex((line) => removedLine.test(line));
      expect([started >= 0, removed > started]).toEqual([true, true]);
      expect(logs.slice(started, removed).filter((line) => wipedLine.test(line))).toHaveLength(wipes.length);
    },
    { timeout: LOG_WAIT_MS },
  );
  await loggedLoad(logs, 'reload', target);
}
