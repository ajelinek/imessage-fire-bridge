// F007 TSM005: a history load and a reset keep the logs and answers to counts. The Mac is a fixture whose Messages
// database holds 250 texts in a group chat made of sentinels (its name, chat GUID, members' handles and their Contacts
// names, the texts and their Messages IDs), written through a HistoryWriter before the app first links (sync-call-record's
// TSM004 setup, whose stand-in records each sync call and its answer); the owner then resets the cloud copy from the
// menu (the alert stand-in choosing Reset). The app's log, the bridge's emulator log and every recorded answer are
// searched for any part of any sentinel (a run of SENTINEL_RUN of its characters), as F005's and F006's privacy specs do
// (TS008). The same holds when the app is started again to resume a first-run load it was stopped in after its 1st
// confirmed push call (history-support's stand-in holding its next call) (TS019).
import { expect, test, vi } from 'vitest';
import { answerResetAlert, heldAfterConfirmedCalls, HistoryWriter, wipedCountsLogged } from './history-support.js';
import { runsFoundIn, sentinel, SENTINEL_RUN } from './sentinels.js';
import {
  bridgeLogSize,
  cloudCopyLineShown,
  expectNoSecretRunsInLogs,
  LOG_WAIT_MS,
  MINUTE_MS,
  recordShown,
  registeredClientId,
  remainingBudgetMs,
  RESETTING,
  UP_TO_DATE,
  waitForUpToDate,
  type MacFixture,
} from './support.js';
import { ANSWERED_STATUS, isWipeCall, pushedLines, stopAndStart, total, withRecordedLinkedApp, type SyncCall } from './sync-call-record.js';

// From the link or the restart, the menu shows the cloud copy up to date within this long; from choosing Reset, within
// this long.
const LOAD_BUDGET_MS = 30_000;
const RESET_BUDGET_MS = 60_000;
// Linking, the load's budget, the reset's budget and the checks after them, with room to spare.
const TEST_TIMEOUT_MS = 180_000;
// The sentinel history (F007 specs TS008): this many texts in one group chat, a minute apart, the newest a minute
// before the history is written; every so many kept only in attributedBody.
const TEXTS = 250;
const ATTRIBUTED_BODY_EVERY = 10;
// The reset removes every text and the group chat.
const REMOVED = TEXTS + 1;
// TS019: the app is stopped after this many confirmed push calls.
const CONFIRMED_BEFORE_STOP = 1;

/** The sentinel history as written before the link: its writer, every sentinel planted, and when the link started. */
type SentinelHistory = { history: HistoryWriter; secrets: string[]; linkedFromMs: number };
/** A history load's lines in the app's log: the lines that open it (by default its started line), and the messages its pushed lines carry (by default every text). */
type LoggedLoad = { opening?: string[]; messages?: number };

test(
  'a history load and a reset of a sentinel history leave no text, handle, name, GUID or Messages ID in either log, and the wipe answers with counts only @TS008 @happyPath',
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
        await waitForUpToDate(app, remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS));
        await history.expectCloudCopyMatches();
        await loggedLoad(logs, {});

        // When the owner chooses "Reset Cloud Copy…" from the menu and then "Reset" in the alert.
        const shown = recordShown(app, cloudCopyLineShown);
        const logsBefore = logs.length;
        const callsBefore = syncCalls.calls.length;
        const chosenAtMs = await answerResetAlert(app, alerts, 'Reset');
        // Then within 60 seconds the menu shows "Cloud copy up to date" after "Resetting cloud copy…", and the cloud
        // copy matches the Mac's Messages database.
        await vi.waitFor(() => expect([shown[0], shown.at(-1)]).toEqual([RESETTING, UP_TO_DATE]), { timeout: remainingBudgetMs(chosenAtMs, RESET_BUDGET_MS), interval: 50 });
        await history.expectCloudCopyMatches();

        // And the app's log holds the reset's started line, a wiped line with counts and duration for each wipe call,
        // then the reload's load lines.
        const wipes = syncCalls.calls.slice(callsBefore).filter(isWipeCall);
        const wipedLine = /^message sync wiped: deleted=\d+ done=(true|false) in \d+ms$/;
        const resetLogs = logs.slice(logsBefore);
        const started = resetLogs.indexOf('message sync reset started');
        expect(started).toBeGreaterThanOrEqual(0);
        expect(resetLogs.slice(started).filter((line) => wipedLine.test(line))).toHaveLength(wipes.length);
        await loggedLoad(resetLogs.slice(started), {});

        // And the bridge's log holds a "sync wiped: messages=<n> chats=<n> client=<the app's client ID>" line for each
        // wipe call, together counting every document removed.
        const logged = await wipedCountsLogged(logOffset, await registeredClientId(keychain), wipes.length);
        expect(logged.reduce((sum, count) => sum + count, 0)).toBe(REMOVED);
        // And each answer to the app's wipe calls, as the test stand-in records it, holds only the count deleted and
        // whether it is done.
        wipes.forEach(expectCountsOnlyAnswer);
        // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
        await expectNoSentinel(secrets, logOffset, logs, syncCalls.calls);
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

test(
  'a resumed first-run load of a sentinel history leaves no text, handle, name, GUID or Messages ID in either log, and its answers carry counts only @TS019 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
    const logOffset = await bridgeLogSize();
    let written: SentinelHistory | undefined;
    let held: Promise<SyncCall> | undefined;
    await withRecordedLinkedApp(
      async (linked) => {
        const { history, secrets } = written as SentinelHistory;
        // And the owner has linked the app to the bridge, and the app is stopped after its 1st confirmed push call.
        await held;
        const [first] = linked.syncCalls.calls;
        await stopAndStart(linked, {
          // (The stand-in passes the app's calls on again once it is stopped.)
          whilePaused: () => Promise.resolve(linked.syncCalls.answerWith(() => undefined)),
          // When the app's main process is started again.
          resumed: async (startedAtMs, { app, logs }) => {
            // Then within 30 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's
            // Messages database.
            await waitForUpToDate(app, remainingBudgetMs(startedAtMs, LOAD_BUDGET_MS));
            await history.expectCloudCopyMatches();
            // And the app's log holds the resumed load's lines: from the ROWID its 1st push call confirmed, the texts after it.
            const confirmed = first?.rowids ?? [];
            await loggedLoad(logs, { opening: [`message sync history load resumed: rows 0-${TEXTS} from row ${Math.max(...confirmed)}`], messages: TEXTS - confirmed.length });
            // And each answer to the app's sync calls, as the test stand-in records it, holds only counts.
            const { calls } = linked.syncCalls;
            calls.filter(({ answer }) => answer !== undefined).forEach(expectCountsOnlyAnswer);
            // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
            await expectNoSentinel(secrets, logOffset, [...linked.launched.logs, ...logs], calls);
          },
        });
      },
      {},
      {},
      // And the Mac's Messages database holds the sentinel history (the stop scripted before the link, so the app has
      // made no more calls by then).
      (mac, _jane, _launched, syncCalls) => {
        written = writeSentinelHistory(mac);
        held = heldAfterConfirmedCalls(syncCalls, CONFIRMED_BEFORE_STOP, LOAD_BUDGET_MS);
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
 * The app's lines for a history load from ROWID 0 up to every text: the lines that open it, in order (by default its
 * started line), the pushed lines with their counts, ROWID ranges and durations, carrying these messages (by default
 * every text), and a finished line with its ROWID range and duration.
 */
async function loggedLoad(logs: string[], { opening = [`message sync history load started: rows 0-${TEXTS}`], messages = TEXTS }: LoggedLoad): Promise<void> {
  const finishedLine = new RegExp(`^message sync history load finished: rows 0-${TEXTS} in \\d+ms$`);
  await vi.waitFor(
    () => {
      const opened = opening.map((expected) => logs.indexOf(expected));
      const started = opened.at(-1) ?? -1;
      const finished = logs.findIndex((line, index) => index > started && finishedLine.test(line));
      expect([opened.every((index, nth) => index > (opened[nth - 1] ?? -1)), finished > started]).toEqual([true, true]);
      const pushed = pushedLines(logs.slice(started, finished));
      expect([total(pushed.map(({ counts }) => counts), 'messages'), pushed.at(-1)?.last]).toEqual([messages, TEXTS]);
    },
    { timeout: LOG_WAIT_MS },
  );
}

/**
 * A sync call's recorded answer holds only counts: a push call's the counts stored, updated, reacted and dropped; a
 * wipe call's the count deleted and whether it is done.
 */
function expectCountsOnlyAnswer(call: SyncCall): void {
  const data = isWipeCall(call)
    ? { deleted: expect.any(Number), done: expect.any(Boolean) }
    : { stored: expect.any(Number), updated: expect.any(Number), reacted: expect.any(Number), dropped: expect.any(Number) };
  expect([call.status, JSON.parse(call.answer ?? '{}')]).toStrictEqual([ANSWERED_STATUS, { result: { data } }]);
}

/** Neither these app log lines, the bridge's log since this offset nor any of these calls' answers holds any part of any sentinel. */
async function expectNoSentinel(secrets: string[], logOffset: number, logs: string[], calls: SyncCall[]): Promise<void> {
  await expectNoSecretRunsInLogs(logs, logOffset, secrets);
  const answers = calls.map(({ answer }) => answer ?? '').join('\n');
  expect(runsFoundIn(answers, secrets, SENTINEL_RUN)).toEqual([]);
}
