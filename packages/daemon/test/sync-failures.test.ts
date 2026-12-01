// F005 TSM006, when a sync call fails: the app retries a failed sync call with growing gaps (5 seconds, doubling),
// from the earliest-written text not yet in the cloud copy, logs each failed call by its ROWID range and the error
// alone, keeps the menu as it was, and retries at once on a new text, so nothing is lost or stored twice (TS017); a
// sync call refused because the app's session expired is made again, once, after a silent session renewal
// (App.withRenewedSession, as F004's calls are: TS018); a sync call refused for another API version holds the app at
// F003's API-mismatch status and sends nothing more until the app is restarted on the bridge's version (TS019); a sync
// call the bridge never answers is given up after the sync call timeout (shortened by a test option) and made again,
// so every text arrives once the bridge answers (TS020). The
// Mac is a fixture and the app's calls go through F003's stand-in in front of the bridge, which records each sync call
// and answers them as the step scripts (sync-call-record's withRecordedLinkedApp, with the safety poll lengthened
// beyond the scenario, as in TSM004). The cloud copy is read as an administrator.
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { API_VERSION } from '../../function/src/api-contract.js';
import {
  caughtUp,
  cloudCopy,
  menuShown,
  SERVER_ERROR_STATUS,
  snapshotsWithAGap,
  storedTokens,
  syncedWithinBudget,
  tokenRequestCount,
  waitForMenuLines,
  watchCloudCopy,
  withRestartedApp,
} from './support.js';
import { HELD, SYNC_CALL_PATH, withRecordedLinkedApp, type SyncCall } from './sync-call-record.js';

const TEXT_COUNT = 450;
// Each text's words, so the test can search the app's log for any of them.
const TEXT_PREFIX = 'Server error text';
// From the restart (and from the text after the errors), the cloud copy holds what the step names within this long.
const SYNC_BUDGET_MS = 10_000;
// "About N seconds": no sooner than N seconds and within N+2 seconds.
const ABOUT_SLACK_MS = 2_000;
const FIRST_RETRY_MS = 5_000;
const SECOND_RETRY_MS = 10_000;
// The gap the app waits after its second retry fails, before it would try again on its own.
const NEXT_RETRY_MS = 2 * SECOND_RETRY_MS;
// The calls the step watches: the first (answered), the first failed one and its two retries.
const WATCHED_CALL_COUNT = 4;
// Linking, the restart, both retries and the catch-up after the errors, with room to spare.
const FAILURES_TEST_TIMEOUT_MS = 90_000;
// From the text, the cloud copy holds it within this long, the session renewal included.
const RENEWAL_BUDGET_MS = 5_000;
const EXPIRED_SESSION_STATUS = 401;
const ANSWERED_STATUS = 200;
// The bridge after a redeploy one API version above the app's (which speaks API_VERSION, the emulator bridge's own).
const REDEPLOYED_VERSION = API_VERSION + 1;
// From the texts, the menu shows the API mismatch within this long.
const MISMATCH_BUDGET_MS = 5_000;
// After the mismatch, the app makes no sync call for at least this long.
const NO_CALL_WINDOW_MS = 10_000;
// Linking, the mismatch, the quiet window and the restart's catch-up, with room to spare.
const MISMATCH_TEST_TIMEOUT_MS = 60_000;
// The sync call timeout (60 seconds in the app), shortened for TS020.
const CALL_TIMEOUT_MS = 5_000;
// The error class the app's log names for a sync call it gave up.
const TIMED_OUT_CLASS = 'TimeoutError';
// Linking, two given-up calls with the retry between them, and the catch-up, with room to spare.
const HOLD_TEST_TIMEOUT_MS = 60_000;

test(
  'sync calls that fail with a server error partway through a backlog are retried with growing gaps from the first unstored text, and nothing is lost or stored twice @TS017 @errorPath',
  { timeout: FAILURES_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge on the emulator suite behind its public address (through the test's stand-in, which records the
    // app's sync calls), with an empty cloud copy.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, bridge, launched, keychain, options }) => {
      // And a test reader is watching the cloud copy.
      const reader = await watchCloudCopy();
      try {
        // And the app's main process is stopped.
        await launched.app.stop();
        // And 450 texts arrive in that chat.
        const texts = Array.from({ length: TEXT_COUNT }, (_, index) => mac.messages.write(jane, { text: `${TEXT_PREFIX} ${index + 1}` }));
        // And the bridge will answer the app's first sync call and then answer its sync calls with a server error.
        syncCalls.answerWith((index) => (index === 0 ? undefined : SERVER_ERROR_STATUS));
        const calls = syncCalls.calls;
        await withRestartedApp(
          keychain,
          async (restarted) => {
            // When the app's main process is started again.
            const startedAtMs = Date.now();
            await restarted.app.start();
            // Then within 10 seconds the cloud copy holds exactly the texts the first sync call carried, the
            // earliest-written ones.
            const first = await vi.waitFor(
              () => {
                expect(calls[0]?.status).toBeDefined();
                return calls[0] as SyncCall;
              },
              { timeout: SYNC_BUDGET_MS },
            );
            const firstTexts = texts.slice(0, first.rowids.length);
            expect(first.rowids).toEqual(firstTexts.map(({ rowid }) => rowid));
            await caughtUp(reader, firstTexts, startedAtMs, SYNC_BUDGET_MS);
            const watched = await vi.waitFor(
              () => {
                expect(calls.length).toBeGreaterThanOrEqual(WATCHED_CALL_COUNT);
                return calls.slice(0, WATCHED_CALL_COUNT);
              },
              { timeout: FIRST_RETRY_MS + SECOND_RETRY_MS + 2 * ABOUT_SLACK_MS + SYNC_BUDGET_MS },
            );
            expect([...(await cloudCopy('messages')).keys()].sort()).toEqual(firstTexts.map(({ guid }) => guid).sort());
            // And the app tried again about 5 seconds after its first failed call, then about 10 seconds after its second.
            const [, failed, firstRetry, secondRetry] = watched as [SyncCall, SyncCall, SyncCall, SyncCall];
            expect(watched.map(({ status }) => status)).toEqual([200, SERVER_ERROR_STATUS, SERVER_ERROR_STATUS, SERVER_ERROR_STATUS]);
            expectAbout(firstRetry.atMs - failed.atMs, FIRST_RETRY_MS);
            expectAbout(secondRetry.atMs - firstRetry.atMs, SECOND_RETRY_MS);
            // And each of the app's sync calls after the first started with the earliest-written text not yet in the
            // cloud copy.
            const unstored = texts[firstTexts.length]?.rowid;
            expect(calls.slice(1).map(({ rowids }) => rowids[0])).toEqual(calls.slice(1).map(() => unstored));
            // And the app's log records each failed call with its ROWID range and the server error, and holds no text.
            const failedCalls = calls.filter(({ status }) => status === SERVER_ERROR_STATUS);
            await vi.waitFor(() => expect(failedCallLines(restarted.logs, failedCalls[0] as SyncCall)).toHaveLength(failedCalls.length));
            expect(restarted.logs.filter((line) => line.includes(TEXT_PREFIX))).toEqual([]);
            // And the menu still shows "Linked".
            expect(menuShown(restarted.app).lines[0]).toBe('Linked');

            // When the bridge answers the app's sync calls again.
            syncCalls.answerWith(() => undefined);
            // And "+15551234567" texts the owner "After the errors", before the app's next retry comes due.
            const callsBeforeAfter = calls.length;
            const after = mac.messages.write(jane, { text: 'After the errors' });
            const all = [...texts, after];
            // Then within 10 seconds the cloud copy holds every one of the 451 texts, each exactly once under its
            // Messages ID.
            const messages = await caughtUp(reader, all, after.writtenAtMs, SYNC_BUDGET_MS);
            // (The new text made the app try again early: its next call came before the retry after the second was due.)
            expect(calls[callsBeforeAfter]?.atMs).toBeLessThan(secondRetry.atMs + NEXT_RETRY_MS);
            expect([...messages.keys()].sort()).toEqual(all.map(({ guid }) => guid).sort());
            expect(all.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
            // And the test reader never saw a text appear before every earlier-written text was present.
            expect(snapshotsWithAGap(reader, all)).toEqual([]);
          },
          options,
        );
      } finally {
        await reader.close();
      }
    });
  },
);

test("a sync call refused because the app's session expired is made again after a silent session renewal, and the text is stored once @TS018 @errorPath", async () => {
  // Given the bridge is running on the emulator suite behind its public address (through the test's stand-in, which
  // records the app's sync calls), with an empty cloud copy, and the owner's account exists and is enabled.
  // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ mac, jane, syncCalls, bridge, launched, keychain }) => {
    const { app, browser } = launched;
    const reader = await watchCloudCopy();
    try {
      const opensBefore = browser.opened.length;
      const pairBefore = await storedTokens(keychain);
      const tokenRequestsBefore = tokenRequestCount(bridge);
      const callsBefore = syncCalls.calls.length;
      // And the bridge's next answer to the app's sync call is a sign-in failure for an expired access token.
      bridge.answerOnceAsExpiredSession(SYNC_CALL_PATH);

      // When "+15551234567" texts the owner "After the renewal".
      const text = mac.messages.write(jane, { text: 'After the renewal' });
      // Then within 5 seconds the cloud copy holds "After the renewal", exactly once.
      const messages = await caughtUp(reader, [text], text.writtenAtMs, RENEWAL_BUDGET_MS);
      expect([...messages.keys()]).toEqual([text.guid]);
      expect(reader.added.get(text.guid)).toBe(1);
      // And the Keychain holds a new token pair for the app, and the app made the sync call again with its new access
      // token: the refused call carried the old one, the session was renewed once, and the repeated call, which the
      // bridge accepted, carried the access token the Keychain now holds. (Two access tokens minted in the same second
      // can be identical, so the renewal is judged by the new refresh token.)
      const pairAfter = await storedTokens(keychain);
      expect(pairAfter.refresh_token).not.toBe(pairBefore.refresh_token);
      expect(tokenRequestCount(bridge)).toBe(tokenRequestsBefore + 1);
      const [refused, repeated] = syncCalls.calls.slice(callsBefore, callsBefore + 2) as [SyncCall, SyncCall];
      expect([refused.status, repeated.status]).toEqual([EXPIRED_SESSION_STATUS, ANSWERED_STATUS]);
      expect(refused.authorization).toBe(`Bearer ${pairBefore.access_token}`);
      expect(repeated.authorization).toBe(`Bearer ${pairAfter.access_token}`);
      expect(repeated.rowids).toEqual([text.rowid]);
      // And the menu still shows "Linked".
      expect(menuShown(app).lines[0]).toBe('Linked');
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensBefore);
    } finally {
      await reader.close();
    }
  });
});

test(
  'a sync call refused for another API version holds the app at the API-mismatch status and sends nothing more until the versions match again @TS019 @errorPath',
  { timeout: MISMATCH_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address (through the test's stand-in, which
    // records the app's sync calls), with an empty cloud copy.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, bridge, launched, keychain, options }) => {
      const { app, logs } = launched;
      // And "+15551234567" texted the owner "Before the redeploy", which is in the cloud copy.
      const before = mac.messages.write(jane, { text: 'Before the redeploy' });
      const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      // And a test reader is watching the cloud copy.
      const reader = await watchCloudCopy();
      try {
        // When the bridge has moved to an API version one above the app's.
        bridge.answerAsApiVersion(REDEPLOYED_VERSION, SYNC_CALL_PATH);
        // And "+15551234567" texts the owner "During 1", then "During 2".
        const during = [mac.messages.write(jane, { text: 'During 1' }), mac.messages.write(jane, { text: 'During 2' })];
        // Then within 5 seconds the menu shows "Needs attention: update the app".
        // And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's.
        await waitForMenuLines(app, ['Needs attention: update the app', `App API v${API_VERSION}, bridge API v${REDEPLOYED_VERSION}.`], MISMATCH_BUDGET_MS);
        // And the app's log names the app's API version and the bridge's API version.
        expect(logs.some((line) => line.includes(`app API v${API_VERSION}`) && line.includes(`bridge API v${REDEPLOYED_VERSION}`))).toBe(true);
        expect(logs.filter((line) => line.includes('During') || line.includes('Before the redeploy'))).toEqual([]);
        // And neither text is in the cloud copy.
        expect([...(await cloudCopy('messages')).keys()]).toEqual([before.guid]);

        // When "+15551234567" texts the owner "During 3".
        const callsBefore = syncCalls.calls.length;
        during.push(mac.messages.write(jane, { text: 'During 3' }));
        // Then the app makes no further sync call within 10 seconds.
        await sleep(NO_CALL_WINDOW_MS);
        expect(syncCalls.calls).toHaveLength(callsBefore);

        // When the bridge is back on the app's API version.
        bridge.answerAgain();
        // And the app's main process is stopped and started again.
        await app.stop();
        await withRestartedApp(
          keychain,
          async (restarted) => {
            const startedAtMs = Date.now();
            await restarted.app.start();
            // Then the menu shows "Linked".
            expect(menuShown(restarted.app).lines[0]).toBe('Linked');
            // And within 10 seconds the cloud copy holds "During 1", "During 2" and "During 3", each exactly once.
            const messages = await caughtUp(reader, during, startedAtMs, SYNC_BUDGET_MS);
            expect([...messages.keys()].sort()).toEqual([before, ...during].map(({ guid }) => guid).sort());
            expect(during.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
            // And the test reader saw them appear in that order.
            expect(snapshotsWithAGap(reader, [before, ...during])).toEqual([]);
            // And "Before the redeploy" is still stored exactly once, with the same updatedAt as before.
            expect(reader.added.get(before.guid)).toBe(1);
            expect(messages.get(before.guid)?.['updatedAt']).toEqual(beforeStored['updatedAt']);
          },
          options,
        );
      } finally {
        await reader.close();
      }
    });
  },
);

test(
  'a sync call the bridge never answers is given up after the sync call timeout and made again, and every text arrives once the bridge answers @TS020 @errorPath',
  { timeout: HOLD_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address (through the test's stand-in, which
    // records the app's sync calls), with an empty cloud copy.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner (with the sync call timeout shortened).
    await withRecordedLinkedApp(
      async ({ mac, jane, syncCalls, launched }) => {
        const { logs } = launched;
        const calls = syncCalls.calls;
        // And a test reader is watching the cloud copy.
        const reader = await watchCloudCopy();
        try {
          // And the bridge holds the app's sync calls.
          syncCalls.answerWith(() => HELD);
          // When "+15551234567" texts the owner "Held 1", then "Held 2".
          const held = [mac.messages.write(jane, { text: 'Held 1' }), mac.messages.write(jane, { text: 'Held 2' })];
          // Then the app gives up its first sync call once the sync call timeout passes, and tries again starting with
          // "Held 1".
          const first = await vi.waitFor(() => madeCall(calls, 0), { timeout: SYNC_BUDGET_MS });
          expect(first.rowids[0]).toBe(held[0]?.rowid);
          const givenUpAtMs = await vi.waitFor(
            () => {
              expect(timedOutLines(logs, first)).not.toEqual([]);
              return Date.now();
            },
            { timeout: CALL_TIMEOUT_MS + ABOUT_SLACK_MS },
          );
          expectAbout(givenUpAtMs - first.atMs, CALL_TIMEOUT_MS);
          const retry = await vi.waitFor(() => madeCall(calls, 1), { timeout: FIRST_RETRY_MS + ABOUT_SLACK_MS });
          expect(retry.rowids[0]).toBe(held[0]?.rowid);
          // And the app's log records the timed-out call with its ROWID range, and holds no text.
          expect(timedOutLines(logs, first)).toHaveLength(1);
          expect(logs.filter((line) => line.includes('Held'))).toEqual([]);
          // And neither text is in the cloud copy.
          expect([...(await cloudCopy('messages')).keys()]).toEqual([]);

          // When the bridge answers the app's sync calls again (while the app's retry is still held).
          syncCalls.answerWith(() => undefined);
          // And "+15551234567" texts the owner "After the hold".
          const after = mac.messages.write(jane, { text: 'After the hold' });
          const all = [...held, after];
          // Then within 10 seconds the cloud copy holds "Held 1", "Held 2" and "After the hold", each exactly once.
          const messages = await caughtUp(reader, all, after.writtenAtMs, SYNC_BUDGET_MS);
          expect([...messages.keys()].sort()).toEqual(all.map(({ guid }) => guid).sort());
          expect(all.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
          // And the test reader saw them appear in that order.
          expect(snapshotsWithAGap(reader, all)).toEqual([]);
        } finally {
          await reader.close();
        }
      },
      { callTimeoutMs: CALL_TIMEOUT_MS },
    );
  },
);

// "About N seconds": no sooner than N seconds and within N+2 seconds.
function expectAbout(gapMs: number, aboutMs: number): void {
  expect(gapMs).toBeGreaterThanOrEqual(aboutMs);
  expect(gapMs).toBeLessThanOrEqual(aboutMs + ABOUT_SLACK_MS);
}

// The app's log lines for a failed sync call over this call's ROWID range, naming the server error's status.
function failedCallLines(logs: string[], { rowids }: SyncCall): string[] {
  const range = `rows ${rowids[0]}-${rowids.at(-1)}`;
  return logs.filter((line) => line.includes(range) && line.includes('failed') && line.includes(String(SERVER_ERROR_STATUS)));
}

// The app's log lines for a sync call given up over this call's ROWID range, naming the timeout's error class.
function timedOutLines(logs: string[], { rowids }: SyncCall): string[] {
  const range = `rows ${rowids[0]}-${rowids.at(-1)}`;
  return logs.filter((line) => line.includes(range) && line.includes('failed') && line.includes(TIMED_OUT_CLASS));
}

// The app's sync call at this place among them; throws until it has been made.
function madeCall(calls: SyncCall[], index: number): SyncCall {
  const call = calls[index];
  expect(call).toBeDefined();
  return call as SyncCall;
}
