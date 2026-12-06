// F015 TS001-TS005 and TS007 (Mac side): crash-safe sending, on the emulator bridge with a fixture Mac and a Messages
// stand-in (send-support.ts), so no test runs the real osascript. A request left claimed or sending by an app that
// stopped mid-send (claimed and marked sending here with the app's own token while it is not running, as the crashed app
// would have) is recovered once its lease ends. A claimed one was never sent, so it goes back to the queue whatever
// chat.db holds. For a sending one the app looks in chat.db first, from when it began sending by its own clock, so a text
// already sent is recorded sent and never sent again, one with no row ends unconfirmed (it may have gone out), never
// sent again, and one with an errored row becomes a failed attempt that retries under F013, even when the app's view of
// a request it was sending itself is still the claimed one. A recovery that fails is tried again later. The bridge's
// lease is short (3 s, past the 2 s grace) and its backoff 1 s doubling to 2 s.
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test, vi } from 'vitest';
import { requestTrpc } from '../../function/test/support.js';
import { GRACE_MS, osascriptCalls, queueSend, sendArgs, sendStatus, SEND_ERROR, statusReaches, STATUS_WAIT_MS, useSendSettings, withSendingApp, type Queued, type Sending } from './send-support.js';
import type { SendRequestFields } from '../src/app-options.js';
import { JANE, withRestartedApp, type LaunchedApp } from './support.js';

const LEASE_SECONDS = 3;
const LEASE_MS = LEASE_SECONDS * 1_000;
const SETTINGS = { backoffBaseSeconds: 1, backoffMaxSeconds: 2, maxAttempts: 4, imessageAttemptsBeforeSms: 4, claimLeaseSeconds: LEASE_SECONDS };
// A recovered request reaches its outcome within this long past its lease.
const RECOVERED_WAIT_MS = LEASE_MS + STATUS_WAIT_MS;
const RECORD_ATTEMPT_PATH = '/trpc/outbox.recordAttempt';
const RECOVER_PATH = '/trpc/outbox.recover';
// How far the stopped app's clock ran behind the bridge's, in the test where it did.
const MAC_BEHIND_MS = 5_000;
// A failed recovery is tried again within this long (its recheck, and a margin).
const RECOVERY_RETRY_WAIT_MS = 10_000;

/** A request the stopped app left behind: claimed, or also marked sending, when the test began marking it, and when the app began sending it by its own clock. */
type LeftBehind = Queued & { leftAt: number; startedAt: number };

test('a text the stopped app had sent is recorded sent as its row on the next start, and never sent again @TS001 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped after Messages sent a text it was sending: its clean row is in chat.db.
    const { mac, jane, messages, token } = sending;
    const request = await leftBehind(sending, 'sending');
    const row = mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error: 0 } });

    // When the app starts again.
    await whenRestarted(sending, async (restarted) => {
      // Then the request is recorded sent as that row, with one sent attempt, and Messages is never asked to send it.
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(sent).toMatchObject({ sentMessageGuid: row.guid, reason: null, attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'sent' }] });
      expect(messages.calls).toEqual([]);
      // (the line follows the bridge's answer, so it may land a moment after the status)
      await vi.waitFor(() => expect(restarted.logs).toContain(`send recovered: requestId=${request.requestId} status=sent`), { interval: 50 });
    });
  }),
);

test('a text the stopped app had sent while its clock ran behind the bridge\'s is still found as its row, and never sent again @TS001', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped after Messages sent a text it was sending, its clock 5 s behind the bridge's: the clean row is
    // dated, by that clock, a moment after it began sending, which is before the bridge's claim time.
    const { mac, jane, messages, token } = sending;
    const request = await leftBehind(sending, 'sending', MAC_BEHIND_MS);
    const row = mac.messages.write(jane, { text: request.text, fromMe: true, sentAtMs: request.startedAt + 500, columns: { error: 0 } });

    // When the app starts again, then it is recorded sent as that row, and Messages is never asked to send it.
    await whenRestarted(sending, async () => {
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(sent).toMatchObject({ sentMessageGuid: row.guid, attempts: [{ n: 1, result: 'sent' }] });
      expect(messages.calls).toEqual([]);
    });
  }),
);

test('a text the stopped app had only claimed goes back to the queue after its lease and is sent once @TS002', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped after claiming a text, before sending it.
    const { jane, messages, token } = sending;
    const request = await leftBehind(sending, 'claimed');

    // When the app starts again.
    await whenRestarted(sending, async (restarted) => {
      // Then once its lease ends it is queued again with no attempt counted, and sent once by the normal path.
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(restarted.logs).toContain(`send recovered: requestId=${request.requestId} status=queued`);
      expect(sent).toMatchObject({ sentMessageGuid: messages.written[0]?.guid, attempts: [{ n: 1, method: 'chat', result: 'sent' }] });
      expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
      expect(messages.calls[0]?.at).toBeGreaterThanOrEqual(request.leftAt + LEASE_MS);
    });
  }),
);

test.each([
  { row: 'a clean', error: 0 },
  { row: 'an errored', error: SEND_ERROR },
])('a text the stopped app had only claimed, with $row row of the same text in chat.db, goes back to the queue and is sent once @TS002', { timeout: 60_000 }, ({ error }) =>
  withSendingApp(async (sending) => {
    // Given the app stopped after claiming a text, before sending it, and a row of the same text (another send's).
    const { mac, jane, messages, token } = sending;
    const request = await leftBehind(sending, 'claimed');
    const other = mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error } });

    // When the app starts again, then it is queued again with no attempt counted, and sent once as its own row.
    await whenRestarted(sending, async (restarted) => {
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(restarted.logs).toContain(`send recovered: requestId=${request.requestId} status=queued`);
      expect(sent).toMatchObject({ sentMessageGuid: messages.written[0]?.guid, attempts: [{ n: 1, result: 'sent' }] });
      expect(sent.sentMessageGuid).not.toBe(other.guid);
      expect(osascriptCalls(messages)).toHaveLength(1);
    });
  }),
);

test('a sending text with no row is not recovered before its lease ends; then it ends unconfirmed and is never sent again @TS003 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped while sending a text that never reached chat.db.
    const { messages, token } = sending;
    const request = await leftBehind(sending, 'sending');

    // When the app starts again.
    await whenRestarted(sending, async (restarted) => {
      // Then until its lease ends nothing is recorded and nothing is sent.
      await delay(Math.max(request.leftAt + LEASE_MS - 500 - Date.now(), 0));
      expect(await sendStatus(token, request.requestId)).toMatchObject({ status: 'sending', attempts: [] });
      expect(messages.calls).toEqual([]);

      // And after it, it may have gone out: a no_match attempt ends it unconfirmed, with no next attempt.
      const unconfirmed = await statusReaches(token, request.requestId, 'unconfirmed', RECOVERED_WAIT_MS);
      expect(unconfirmed).toMatchObject({ reason: 'no_match', nextAttemptAt: null, attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'no_match' }] });
      await vi.waitFor(() => expect(restarted.logs).toContain(`send recovered: requestId=${request.requestId} status=unconfirmed`), { interval: 50 });

      // And Messages is never asked to send it.
      await delay(SETTINGS.backoffMaxSeconds * 1_000 + 500);
      expect(messages.calls).toEqual([]);
    });
  }),
);

test('a sending text whose row has a send error fails as send_error and is retried @TS004 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped while sending a text whose row Messages wrote with a send error.
    const { mac, jane, messages, token } = sending;
    const request = await leftBehind(sending, 'sending');
    mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error: SEND_ERROR } });

    // When the app starts again.
    await whenRestarted(sending, async (restarted) => {
      // Then a send_error attempt puts it in retry_wait, and the retry is confirmed by its own row, not the errored one.
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(restarted.logs).toContain(`send recovered: requestId=${request.requestId} status=retry_wait`);
      expect(sent).toMatchObject({
        sentMessageGuid: messages.written[0]?.guid,
        attempts: [
          { n: 1, service: 'iMessage', result: 'error' },
          { n: 2, service: 'iMessage', result: 'sent' },
        ],
      });
      expect(osascriptCalls(messages)).toHaveLength(1);
    });
  }),
);

test('a send whose record fails in a live app is recovered as sent by the same app after its lease, sent once @TS005 @errorPath', { timeout: 60_000 }, async () => {
  // Given the bridge is down for the app's record of each attempt.
  const outage: FetchLike = async (url, init) => (String(url).includes(RECORD_ATTEMPT_PATH) ? new Response('unavailable', { status: 503 }) : fetch(url, init));
  await withSendingApp(
    async ({ messages, launched, token }) => {
      await useSendSettings(SETTINGS);

      // When a client queues a text, Messages sends it, and the app cannot record it.
      const request = await queueSend(token, JANE);
      const failedLine = `send failed (BridgeRefusalError): requestId=${request.requestId}`;
      await vi.waitFor(() => expect(launched.logs).toContain(failedLine), { timeout: GRACE_MS + STATUS_WAIT_MS, interval: 50 });

      // Then after its lease the same app recovers it as sent, as the row Messages wrote, and sent it only once.
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(sent).toMatchObject({ sentMessageGuid: messages.written[0]?.guid, attempts: [{ n: 1, result: 'sent' }] });
      await vi.waitFor(() => expect(launched.logs).toContain(`send recovered: requestId=${request.requestId} status=sent`), { interval: 50 });
      expect(osascriptCalls(messages)).toHaveLength(1);
    },
    { fetch: outage },
  );
});

test('a send whose record fails while the app still holds it as claimed is recovered as sent, sent once @TS005 @errorPath', { timeout: 60_000 }, async () => {
  // Given the bridge is down for the app's record of each attempt, and, when that fails, the app's view of the request is
  // still the claimed one (its listener lagging, or reconnecting, has not delivered sending).
  let app: LaunchedApp['app'] | undefined;
  let heldAsClaimed = 0;
  const outage: FetchLike = async (url, init) => {
    if (!String(url).includes(RECORD_ATTEMPT_PATH)) return fetch(url, init);
    if (app !== undefined) heldAsClaimed += holdAsClaimed(app);
    return new Response('unavailable', { status: 503 });
  };
  await withSendingApp(
    async ({ messages, launched, token }) => {
      app = launched.app;
      await useSendSettings(SETTINGS);

      // When a client queues a text, Messages sends it, and the app cannot record it.
      const request = await queueSend(token, JANE);
      const failedLine = `send failed (BridgeRefusalError): requestId=${request.requestId}`;
      await vi.waitFor(() => expect(launched.logs).toContain(failedLine), { timeout: GRACE_MS + STATUS_WAIT_MS, interval: 50 });
      expect(heldAsClaimed).toBe(1);

      // Then after its lease the same app still looks in chat.db for it, recovers it as sent as the row Messages wrote, and
      // sent it only once.
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(sent).toMatchObject({ sentMessageGuid: messages.written[0]?.guid, attempts: [{ n: 1, result: 'sent' }] });
      expect(osascriptCalls(messages)).toHaveLength(1);
    },
    { fetch: outage },
  );
});

test('a recovery that fails is tried again later and recovers the text as sent @TS005 @errorPath', { timeout: 60_000 }, async () => {
  // Given the bridge is down for the app's first recovery call.
  let recoverCalls = 0;
  const outage: FetchLike = async (url, init) => (String(url).includes(RECOVER_PATH) && ++recoverCalls === 1 ? new Response('unavailable', { status: 503 }) : fetch(url, init));
  await withSendingApp(
    async (sending) => {
      // And the app stopped after Messages sent a text it was sending.
      const { mac, jane, messages, token } = sending;
      const request = await leftBehind(sending, 'sending');
      const row = mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error: 0 } });

      // When the app starts again, and its first recovery of the text fails.
      await whenRestarted(sending, async (restarted) => {
        const failedLine = `send failed (BridgeRefusalError): requestId=${request.requestId}`;
        await vi.waitFor(() => expect(restarted.logs).toContain(failedLine), { timeout: RECOVERED_WAIT_MS, interval: 50 });

        // Then, with nothing else to wake it, the app tries again and records it sent as its row, never sending it.
        const sent = await statusReaches(token, request.requestId, 'sent', RECOVERY_RETRY_WAIT_MS);
        expect(sent).toMatchObject({ sentMessageGuid: row.guid, attempts: [{ n: 1, result: 'sent' }] });
        expect(recoverCalls).toBe(2);
        expect(messages.calls).toEqual([]);
      });
    },
    { fetch: outage },
  );
});

test('a sending text with both an errored and a clean row is recovered as sent, as the clean row @TS007', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    // Given the app stopped while sending a text with a clean row in chat.db, and a newer errored one.
    const { mac, jane, messages, token } = sending;
    const request = await leftBehind(sending, 'sending');
    const clean = mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error: 0 } });
    mac.messages.write(jane, { text: request.text, fromMe: true, columns: { error: SEND_ERROR } });

    // When the app starts again, then it is recorded sent as the clean row, and never sent again.
    await whenRestarted(sending, async () => {
      const sent = await statusReaches(token, request.requestId, 'sent', RECOVERED_WAIT_MS);
      expect(sent).toMatchObject({ sentMessageGuid: clean.guid, attempts: [{ n: 1, result: 'sent' }] });
      expect(messages.calls).toEqual([]);
    });
  }),
);

/**
 * With the app stopped, a client queues a text, and the app's token claims it (and marks it sending, by chat, when asked,
 * started now by the app's clock, which ran this far behind the bridge's), as the app would have before it stopped.
 */
async function leftBehind({ launched, token }: Sending, status: 'claimed' | 'sending', macBehindMs = 0): Promise<LeftBehind> {
  await useSendSettings(SETTINGS);
  await launched.app.stop();
  const request = await queueSend(token, JANE);
  const leftAt = Date.now();
  const startedAt = leftAt - macBehindMs;
  expect((await requestTrpc(token, 'outbox.claim', { requestId: request.requestId })).status).toBe(200);
  if (status === 'sending') expect((await requestTrpc(token, 'outbox.markSending', { requestId: request.requestId, method: 'chat', startedAt })).status).toBe(200);
  return { ...request, leftAt, startedAt };
}

/**
 * Puts each request the app holds as sending back as the claimed one it was before, as a listener that has not yet
 * delivered sending holds it (the link's map, written here only to stand in for that lag): how many.
 */
function holdAsClaimed(app: LaunchedApp['app']): number {
  const held = app.openSendRequests as Map<string, SendRequestFields>;
  const sending = [...held].filter(([, fields]) => fields['status'] === 'sending');
  for (const [requestId, fields] of sending) held.set(requestId, { ...fields, status: 'claimed', sendingAt: null, sendingMethod: null, sendingStartedAt: null });
  return sending.length;
}

/** Runs the body with the app started again on the same keychain and fixture Mac. */
function whenRestarted({ keychain, options }: Sending, body: (restarted: LaunchedApp) => Promise<void>): Promise<void> {
  return withRestartedApp(
    keychain,
    async (restarted) => {
      await restarted.app.start();
      await body(restarted);
    },
    options,
  );
}
