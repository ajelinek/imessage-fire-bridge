// F013 TS001-TS005 (Mac side): the linked app retries a failed send when the bridge says it is due, through Messages'
// SMS account once the bridge says SMS, on the emulator bridge with a fixture Mac and a Messages stand-in
// (send-support.ts), so no test runs the real osascript. The bridge's send settings are small (1 s doubling to 2 s, 4
// attempts, 2 of them as iMessage), so a request goes through all its attempts within seconds; a retry still never
// starts so soon that the previous attempt's row could confirm it. Since F014 an SMS participant attempt that fails is
// followed by a new conversation (ui).
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test, vi } from 'vitest';
import { GRACE_MS, osascriptCalls, queueSend, sendStatus, sentAsSms, sendArgs, SEND_ERROR, statusReaches, STATUS_WAIT_MS, useSendSettings, withSendingApp } from './send-support.js';
import { JANE } from './support.js';

const SMALL = { backoffBaseSeconds: 1, backoffMaxSeconds: 2, maxAttempts: 4, imessageAttemptsBeforeSms: 2 };
// A request with 4 attempts, 1 + 2 + 2 s apart, ends within this long.
const ALL_ATTEMPTS_MS = 5_000 + STATUS_WAIT_MS;
const RECORD_ATTEMPT_PATH = '/trpc/outbox.recordAttempt';

test('a send that fails once is retried after the base delay and recorded sent, with both attempts @TS001 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ jane, messages, token }) => {
    // Given small send settings, and Messages failing the first send and sending the second.
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'sends'];

    // When a client queues a text to Jane.
    const request = await queueSend(token, JANE);

    // Then it is sent on the second attempt, with both attempts recorded, the failure first.
    const sent = await statusReaches(token, request.requestId, 'sent', ALL_ATTEMPTS_MS);
    expect(sent).toMatchObject({
      reason: null,
      nextAttemptAt: null,
      sentMessageGuid: messages.written[0]?.guid,
      attempts: [
        { n: 1, service: 'iMessage', method: 'chat', result: 'error', error: 'osascript exit 1 (-1728)' },
        { n: 2, service: 'iMessage', method: 'participant', result: 'sent' },
      ],
    });
    expect(sendArgs(messages)).toEqual([
      [request.text, jane.guid],
      [request.text, JANE],
    ]);

    // And the second send waited at least the base delay after the first.
    const [first, second] = messages.calls;
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(SMALL.backoffBaseSeconds * 1_000);
  }),
);

test('a phone number whose iMessage attempts fail is sent by SMS, as a participant of the SMS account @TS003', { timeout: 60_000 }, () =>
  withSendingApp(async ({ jane, messages, token }) => {
    // Given small send settings (2 attempts as iMessage), and Messages failing the first two sends.
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'fails', 'sends'];

    // When a client queues a text to Jane's number.
    const request = await queueSend(token, JANE);

    // Then the third attempt goes to her number through the SMS account, argv only, and sends it.
    const sent = await statusReaches(token, request.requestId, 'sent', ALL_ATTEMPTS_MS);
    expect(sendArgs(messages)).toEqual([
      [request.text, jane.guid],
      [request.text, JANE],
      [request.text, JANE],
    ]);
    expect(messages.calls.map(sentAsSms)).toEqual([false, false, true]);
    expect(messages.calls[2]?.args[1]).not.toContain(request.text);
    expect(sent).toMatchObject({
      sentMessageGuid: messages.written[0]?.guid,
      attempts: [
        { n: 1, service: 'iMessage', method: 'chat', result: 'error' },
        { n: 2, service: 'iMessage', method: 'participant', result: 'error' },
        { n: 3, service: 'SMS', method: 'participant', result: 'sent' },
      ],
    });
  }),
);

test('a send that fails every attempt ends failed, exhausted, after exactly its attempts, each recorded @TS004 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, and Messages failing every send: the new-conversation one for want of Accessibility,
    // before Return could be pressed (a failure once it may have been pressed ends unconfirmed, new-recipient.test.ts).
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'fails', 'fails', 'deniesAccessibility'];
    messages.behavior = 'fails';

    // When a client queues a text to Jane's number.
    const request = await queueSend(token, JANE);

    // Then it ends failed after its 4 attempts, 2 as iMessage and 2 as SMS (the second in a new conversation), each with
    // its service, method and result.
    const failed = await statusReaches(token, request.requestId, 'failed', ALL_ATTEMPTS_MS);
    expect(failed).toMatchObject({ reason: 'attempts_exhausted', sentMessageGuid: null, nextAttemptAt: null });
    expect(failed.attempts.map(({ n, service, method, result }) => ({ n, service, method, result }))).toEqual([
      { n: 1, service: 'iMessage', method: 'chat', result: 'error' },
      { n: 2, service: 'iMessage', method: 'participant', result: 'error' },
      { n: 3, service: 'SMS', method: 'participant', result: 'error' },
      { n: 4, service: 'SMS', method: 'ui', result: 'error' },
    ]);

    // And no fifth send is tried.
    await delay(SMALL.backoffMaxSeconds * 1_000);
    expect(osascriptCalls(messages)).toHaveLength(SMALL.maxAttempts);
  }),
);

test('a sent row with an error is retried like a Messages error @TS005 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings with every attempt as iMessage, and Messages writing a row with a send error, then sending.
    await useSendSettings({ ...SMALL, imessageAttemptsBeforeSms: SMALL.maxAttempts });
    messages.plan = ['sendsWithError', 'sends'];

    // When a client queues a text to Jane.
    const request = await queueSend(token, JANE);

    // Then the failure is retried, and the second attempt sends it.
    const sent = await statusReaches(token, request.requestId, 'sent', GRACE_MS + ALL_ATTEMPTS_MS);
    expect(sent.attempts).toMatchObject([
      { n: 1, service: 'iMessage', result: 'error', error: `Messages error ${SEND_ERROR}` },
      { n: 2, service: 'iMessage', result: 'sent' },
    ]);
  }),
);

test('a send osascript made with no sent row in the grace ends unconfirmed after that one send, never retried @TS005 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, and Messages taking the send but writing no row.
    await useSendSettings(SMALL);
    messages.behavior = 'writesNothing';

    // When a client queues a text to Jane.
    const request = await queueSend(token, JANE);

    // Then it may have gone out: unconfirmed as no_match, with its one attempt and no next attempt.
    const unconfirmed = await statusReaches(token, request.requestId, 'unconfirmed', GRACE_MS + STATUS_WAIT_MS);
    expect(unconfirmed).toMatchObject({ reason: 'no_match', sentMessageGuid: null, nextAttemptAt: null, attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'no_match' }] });

    // And it is never sent again.
    await delay(SMALL.backoffMaxSeconds * 1_000 + 500);
    expect(osascriptCalls(messages)).toHaveLength(1);
    expect(await sendStatus(token, request.requestId)).toMatchObject({ status: 'unconfirmed', attempts: [{ n: 1 }] });
  }),
);

test('a retry soon after a send error is confirmed by its own late row, not by the error\'s row @TS005 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given a 1 s base delay with every attempt as iMessage, and Messages writing a row with a send error, then sending
    // the retry but writing its row only after the app has first read chat.db for it.
    await useSendSettings({ ...SMALL, imessageAttemptsBeforeSms: SMALL.maxAttempts });
    messages.plan = ['sendsWithError', 'sendsLate'];

    // When a client queues a text to Jane.
    const request = await queueSend(token, JANE);

    // Then the retry is recorded sent, as its own row, and nothing is sent a third time.
    const sent = await statusReaches(token, request.requestId, 'sent', GRACE_MS + ALL_ATTEMPTS_MS);
    expect(sent).toMatchObject({
      sentMessageGuid: messages.written[1]?.guid,
      attempts: [
        { n: 1, service: 'iMessage', result: 'error', error: `Messages error ${SEND_ERROR}` },
        { n: 2, service: 'iMessage', result: 'sent' },
      ],
    });
    expect(messages.calls).toHaveLength(2);
  }),
);

test('a bridge outage while recording a send records no attempt and sends nothing again @TS005 @errorPath', { timeout: 60_000 }, async () => {
  // Given the bridge is down for the app's record of each attempt.
  const outage: FetchLike = async (url, init) => (String(url).includes(RECORD_ATTEMPT_PATH) ? new Response('unavailable', { status: 503 }) : fetch(url, init));
  await withSendingApp(
    async ({ messages, launched, token }) => {
      await useSendSettings(SMALL);

      // When a client queues a text, and Messages sends it.
      const request = await queueSend(token, JANE);
      await statusReaches(token, request.requestId, 'sending');
      const failedLine = `send failed (BridgeRefusalError): requestId=${request.requestId}`;
      await vi.waitFor(() => expect(launched.logs).toContain(failedLine), { timeout: GRACE_MS + STATUS_WAIT_MS, interval: 50 });

      // Then no attempt is recorded, the request stays where it was, and it is not sent again.
      await delay(SMALL.backoffMaxSeconds * 1_000);
      expect(await sendStatus(token, request.requestId)).toMatchObject({ status: 'sending', attempts: [] });
      expect(messages.calls).toHaveLength(1);
    },
    { fetch: outage },
  );
});
