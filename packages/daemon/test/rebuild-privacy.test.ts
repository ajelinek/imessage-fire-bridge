// F007 TSM005: a history load and a rebuild keep the logs and answers to counts. The Mac is a fixture whose Messages
// database holds 250 texts in a group chat made of sentinels (its name, chat GUID, members' handles and their Contacts
// names, the texts and their Messages IDs), written through a HistoryWriter before the app first links (sync-call-record's
// TSM004 setup, whose stand-in records each sync call and its answer); the owner then rebuilds the cloud copy from the
// menu (the alert stand-in choosing Rebuild). The app's log, the bridge's emulator log and every recorded answer are
// searched for any part of any sentinel (a run of SENTINEL_RUN of its characters), as F005's and F006's privacy specs do
// (TS008). The same holds when the app's main process is started again over that history (TS019): to resume a
// first-run load it was stopped in after its 1st confirmed push call, or a rebuild it was stopped in after its 1st
// confirmed wipe call (history-support's stand-in holding its next call), or, once the load has finished, to run an
// upgrade load (its watermark file replaced by F006's, sync-call-record's replaceWatermark) or a catch-up load (chat.db
// replaced by an older backup, HistoryWriter.restoreOlderBackup); every recorded answer then holds only counts.
import { expect, test, vi } from 'vitest';
import type { BridgeApp } from '../src/app.js';
import { chooseRebuildInAlert, heldAfterConfirmedCalls, historyLoaded, HistoryWriter, wipedCountsLogged } from './history-support.js';
import { runsFoundIn, sentinel, SENTINEL_RUN } from './sentinels.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  cloudCopy,
  cloudCopyLineShown,
  LOG_WAIT_MS,
  MINUTE_MS,
  rebuildPromptShown,
  recordShown,
  registeredClientId,
  remainingBudgetMs,
  UP_TO_DATE,
  waitForUpToDate,
  type MacFixture,
} from './support.js';
import {
  ANSWERED_STATUS,
  isWipeCall,
  pushedLines,
  replaceWatermark,
  stopAndStart,
  total,
  WIPE_PROCEDURE,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
  type SyncCallRecord,
} from './sync-call-record.js';

// From the link, the menu shows the cloud copy up to date within this long; from choosing Rebuild, within this long.
const LOAD_BUDGET_MS = 30_000;
const REBUILD_BUDGET_MS = 60_000;
// Linking, the load's budget, the rebuild's budget and the checks after them, with room to spare.
const TEST_TIMEOUT_MS = 180_000;
// The sentinel history (F007 specs TS008): this many texts in one group chat, a minute apart, the newest a minute
// before the history is written; every so many kept only in attributedBody.
const TEXTS = 250;
const ATTRIBUTED_BODY_EVERY = 10;
// The rebuild removes every text and the group chat.
const REMOVED = TEXTS + 1;
const REBUILDING = 'Rebuilding:';
// TS019: the app is stopped after this many confirmed push or wipe calls; the older backup holds only the sentinel
// history's first rows (message sequence value as many).
const CONFIRMED_BEFORE_STOP = 1;
const BACKUP_ROWS = 200;
const MOVED_BACK = 'message sync history moved back: rebuild recommended';
const REBUILD_RESUMED = 'message sync rebuild resumed: phase=removing';
const OLD_COPY_REMOVED = /^message sync rebuild removed the old copy: deleted=\d+ in \d+ms$/;

/** The sentinel history as written before the link: its writer, every sentinel planted, and when the link started. */
type SentinelHistory = { history: HistoryWriter; secrets: string[]; linkedFromMs: number };
/**
 * A history load's lines in the app's log: its kind and target ROWID, the lines that open it (each as logged, or its
 * pattern; by default its started line), and the messages its pushed lines carry (by default every text).
 */
type LoggedLoad = { kind: string; target: number; opening?: (string | RegExp)[]; messages?: number };
/**
 * One of TS019's Examples: its kind; what brings the app to its stop, set up before the link with the stand-in's record
 * of the app's sync calls (and run on the linked app); the change made while the app is stopped; the copy outcome after
 * the restart; and the restarted app's lines for its subject, given every sync call recorded.
 */
type RestartedLoad = {
  kind: string;
  untilStopped(syncCalls: SyncCallRecord): (linked: RecordedLinkedApp) => Promise<unknown>;
  whilePaused(linked: RecordedLinkedApp, history: HistoryWriter): void;
  expectCopy(app: BridgeApp, history: HistoryWriter): Promise<void>;
  logged(calls: SyncCall[]): LoggedLoad;
};

const RESTARTED_LOADS: RestartedLoad[] = [
  {
    kind: 'A resumed first-run load',
    // The cloud copy is empty, the owner has linked the app to the bridge, and the app is stopped after its 1st
    // confirmed push call (scripted before the link, so the app has made no more calls by then).
    untilStopped: (syncCalls) => {
      const held = heldAfterConfirmedCalls(syncCalls, CONFIRMED_BEFORE_STOP, LOAD_BUDGET_MS);
      return () => held;
    },
    // (The stand-in passes the app's calls on again once it is stopped.)
    whilePaused: ({ syncCalls }) => syncCalls.answerWith(() => undefined),
    // The cloud copy matches the Mac's Messages database.
    expectCopy: (_app, history) => history.expectCloudCopyMatches(),
    // The resumed load: from the ROWID its 1st push call confirmed, the texts after it.
    logged: ([first]) => {
      const confirmed = first?.rowids ?? [];
      return { kind: 'fresh', target: TEXTS, opening: [resumedLine('fresh', Math.max(...confirmed))], messages: TEXTS - confirmed.length };
    },
  },
  {
    kind: 'An upgrade load',
    // The app is linked as the owner, its history load has finished, and with the app's main process stopped the app's
    // watermark file is replaced by a watermark file from F006 whose rowid is the newest text's.
    untilStopped: () => historyLoaded,
    whilePaused: ({ options }) => expect(replaceWatermark(options, 'from F006')).toBe(TEXTS),
    // The cloud copy matches the Mac's Messages database, and the menu shows no rebuild prompt.
    expectCopy: async (app, history) => {
      await history.expectCloudCopyMatches();
      expect(rebuildPromptShown(app)).toBe(false);
    },
    logged: () => ({ kind: 'upgrade', target: TEXTS }),
  },
  {
    kind: 'A catch-up load',
    // The app is linked as the owner, its history load has finished, and with the app's main process stopped the Mac's
    // Messages database is replaced by an older backup of it holding only its first 200 rows, whose message sequence
    // value is 200.
    untilStopped: () => historyLoaded,
    whilePaused: (_linked, history) => history.restoreOlderBackup(BACKUP_ROWS),
    // The cloud copy holds every message of the Mac's Messages database, and the menu shows the rebuild prompt.
    expectCopy: async (app, history) => {
      const stored = [...(await cloudCopy('messages')).keys()];
      expect(stored).toEqual(expect.arrayContaining(history.texts.map(({ guid }) => guid)));
      expect(rebuildPromptShown(app)).toBe(true);
    },
    // The moved-backwards check, then the catch-up load up to the backup's highest ROWID.
    logged: () => ({ kind: 'catchup', target: BACKUP_ROWS, opening: [MOVED_BACK, startedLine('catchup', BACKUP_ROWS)], messages: BACKUP_ROWS }),
  },
  {
    kind: 'A resumed rebuild',
    // The app is linked as the owner, its history load has finished, the owner chose "Rebuild Cloud Copy…" from the menu
    // and then "Rebuild" in the alert, and the app is stopped after its 1st confirmed wipe call of the rebuild.
    untilStopped: () => async (linked) => {
      await historyLoaded(linked);
      const { setup: held } = await chooseRebuildInAlert(linked.launched.app, linked.alerts, () =>
        heldAfterConfirmedCalls(linked.syncCalls, CONFIRMED_BEFORE_STOP, REBUILD_BUDGET_MS, WIPE_PROCEDURE),
      );
      await held;
    },
    whilePaused: ({ syncCalls }) => syncCalls.answerWith(() => undefined),
    expectCopy: (_app, history) => history.expectCloudCopyMatches(),
    // The resumed rebuild, in its removing phase (its 1st wipe call deleted the messages, its next deletes the chat),
    // then its reload from ROWID 0.
    logged: () => ({ kind: 'reload', target: TEXTS, opening: [REBUILD_RESUMED, OLD_COPY_REMOVED, startedLine('reload', TEXTS)] }),
  },
];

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
        await waitForUpToDate(app, remainingBudgetMs(linkedFromMs, LOAD_BUDGET_MS));
        await history.expectCloudCopyMatches();
        // (The texts are chat.db's only rows, so its highest ROWID is their count.)
        const target = TEXTS;
        await loggedLoad(logs, { kind: 'fresh', target });

        // When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert.
        const shown = recordShown(app, cloudCopyLineShown);
        const logsBefore = logs.length;
        const callsBefore = syncCalls.calls.length;
        const { chosenAtMs } = await chooseRebuildInAlert(app, alerts);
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
        const wipes = syncCalls.calls.slice(callsBefore).filter(isWipeCall);
        await loggedRebuild(logs.slice(logsBefore), target, wipes);

        // And the bridge's log holds a "sync wiped: messages=<n> chats=<n> client=<the app's client ID>" line for each
        // wipe call.
        const clientId = await registeredClientId(keychain);
        const logged = await wipedCountsLogged(logOffset, clientId, wipes.length);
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

test.each(RESTARTED_LOADS)(
  '$kind of a sentinel history leaves no text, handle, name, GUID or Messages ID in either log, and its answers carry counts only @TS019 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async (restartedLoad) => {
    // Given the bridge is running on the emulator suite behind its public address.
    const logOffset = await bridgeLogSize();
    let written: SentinelHistory | undefined;
    let untilStopped: ((linked: RecordedLinkedApp) => Promise<unknown>) | undefined;
    await withRecordedLinkedApp(
      async (linked) => {
        const { history, secrets } = written as SentinelHistory;
        // And <before>.
        await untilStopped?.(linked);
        let shown: (string | undefined)[] = [];
        await stopAndStart(linked, {
          whilePaused: () => Promise.resolve(restartedLoad.whilePaused(linked, history)),
          beforeStart: ({ app }) => (shown = recordShown(app, cloudCopyLineShown)),
          // When the app's main process is started again.
          resumed: async (startedAtMs, { app, logs }) => {
            // Then within 30 seconds the menu shows "Cloud copy up to date".
            await upToDateAfterLoading(app, shown, startedAtMs);
            // And <copy outcome>.
            await restartedLoad.expectCopy(app, history);
            // And the app's log holds lines for the <log subject> that carry counts, ROWID ranges, phases and durations.
            const { calls } = linked.syncCalls;
            await loggedLoad(logs, restartedLoad.logged(calls));
            // And each answer to the app's sync calls since the start, as the test stand-in records it, holds only
            // counts and, for a wipe call, whether it is done.
            calls.filter(({ answer }) => answer !== undefined).forEach(expectCountsOnlyAnswer);
            // And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel.
            await expectNoSentinel(secrets, logOffset, [...linked.launched.logs, ...logs], calls);
          },
        });
      },
      {},
      {},
      // And the Mac's Messages database holds the sentinel history.
      (mac, _jane, _launched, syncCalls) => {
        written = writeSentinelHistory(mac);
        untilStopped = restartedLoad.untilStopped(syncCalls);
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
 * The app's lines for a history load of this kind from ROWID 0 up to this target: the lines that open it, in order (by
 * default a started line with its kind and ROWID range), the pushed lines with their counts, ROWID ranges and
 * durations, carrying these messages (by default every text), and a finished line with its kind, ROWID range and
 * duration.
 */
async function loggedLoad(logs: string[], { kind, target, opening = [startedLine(kind, target)], messages = TEXTS }: LoggedLoad): Promise<void> {
  const finishedLine = new RegExp(`^message sync history load finished: kind=${kind} rows 0-${target} in \\d+ms$`);
  await vi.waitFor(
    () => {
      const opened = opening.map((expected) => logs.findIndex((line) => (typeof expected === 'string' ? line === expected : expected.test(line))));
      const started = opened.at(-1) ?? -1;
      const finished = logs.findIndex((line, index) => index > started && finishedLine.test(line));
      expect([opened.every((index, nth) => index > (opened[nth - 1] ?? -1)), finished > started]).toEqual([true, true]);
      const pushed = pushedLines(logs.slice(started, finished));
      expect([total(pushed.map(({ counts }) => counts), 'messages'), pushed.at(-1)?.last]).toEqual([messages, target]);
    },
    { timeout: LOG_WAIT_MS },
  );
}

/** A history load's started line: its kind and ROWIDs, from 0 up to its target. */
function startedLine(kind: string, target: number): string {
  return `message sync history load started: kind=${kind} rows 0-${target}`;
}

/** A history load of this kind up to every text, resumed from the file at the ROWID it was saved at. */
function resumedLine(kind: string, fromRowid: number): string {
  return `message sync history load resumed: kind=${kind} rows 0-${TEXTS} from row ${fromRowid}`;
}

/**
 * Within 30 seconds of the start, the menu showed a cloud-copy line other than "Cloud copy up to date" (the load, or the
 * rebuild resuming), then "Cloud copy up to date", and shows it now.
 */
async function upToDateAfterLoading(app: BridgeApp, shown: (string | undefined)[], startedAtMs: number): Promise<void> {
  await vi.waitFor(
    () => {
      const loading = shown.findIndex((line) => line !== undefined && line !== UP_TO_DATE);
      expect([loading >= 0, shown.slice(loading + 1).includes(UP_TO_DATE), cloudCopyLineShown(app)]).toEqual([true, true, UP_TO_DATE]);
    },
    { timeout: remainingBudgetMs(startedAtMs, LOAD_BUDGET_MS), interval: 50 },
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
  const bridgeLog = await bridgeLogLinesWithin(logOffset, (lines) => lines.join('\n'));
  const answers = calls.map(({ answer }) => answer ?? '').join('\n');
  for (const searched of [logs.join('\n'), bridgeLog, answers]) expect(runsFoundIn(searched, secrets, SENTINEL_RUN)).toEqual([]);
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
  await loggedLoad(logs, { kind: 'reload', target });
}
