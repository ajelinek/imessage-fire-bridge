// F013 (bridge side): a send's hard failures retry. Each failed attempt the Mac app records puts the request in
// retry_wait until nextAttemptAt (backoffBaseSeconds doubling to backoffMaxSeconds), where a claim waits for it, until
// maxAttempts end it failed (attempts_exhausted); after imessageAttemptsBeforeSms failed attempts a phone number's claim
// answers SMS, whatever service the rows that failed them were on. The Mac app's calls are made here as it makes them (createCaller); no text is ever sent.
// TS002: the backoff, and a claim before nextAttemptAt. TS003: the SMS switch, never for an email or chat. TS004:
// exhaustion. TS005: no_match and send_error retry too. TS006: a request keeps the limits it was created with (F025: its
// backoff is the settings' at each failure, settings.test.ts). TS007: an
// RCS attempt is recorded as RCS. F014 TS006 (tagged @F014-TS006): a claim answers the method of the request's previous
// attempt (lastMethod), so the Mac app can escalate a new recipient to a new conversation (ui), and a ui attempt's
// reasons are recorded; API 8 or later.
import { afterAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { retryDelayMs } from '../src/outbox-store.js';
import { agent, claimWhenDue, failAttempt, mac, outboxFields, queue, recordFailure, servicesClaimed } from './outbox-calls.js';
import { clearCloudCopy, clearOutbox, collectionDocuments, deleteDocuments, seedCloudCopy, writeSendSettings } from './support.js';

const PHONE = '+15551234567';
const EMAIL = 'bob@example.com';
const GROUP = 'iMessage;+;chat-soccer';
const SENT_AT = Date.UTC(2026, 11, 3, 16, 30);
// The small limits these tests run with: 1 s doubling to 2 s, 4 attempts, 2 of them as iMessage.
const SMALL = { backoffBaseSeconds: 1, backoffMaxSeconds: 2, maxAttempts: 4, imessageAttemptsBeforeSms: 2 };
beforeEach(clearAll);
afterAll(clearAll);

test('a failed attempt waits the base delay, doubling per failure up to the cap, and the default backoff is 30 s doubling to 1 h @TS002', () => {
  expect([1, 2, 3].map((n) => retryDelayMs(n, { backoffBaseSeconds: 1, backoffMaxSeconds: 2 }))).toEqual([1_000, 2_000, 2_000]);
  const defaults = Array.from({ length: 14 }, (_, index) => retryDelayMs(index + 1, { backoffBaseSeconds: 30, backoffMaxSeconds: 3_600 }) / 1_000);
  expect(defaults).toEqual([30, 60, 120, 240, 480, 960, 1_920, 3_600, 3_600, 3_600, 3_600, 3_600, 3_600, 3_600]);
});

test('each failed attempt puts the request in retry_wait until nextAttemptAt, and a claim before then gets nothing @TS002 @TS004', { timeout: 30_000 }, async () => {
  // Given small limits, and a queued text.
  await writeSendSettings(SMALL);
  const requestId = await queue(PHONE);
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true, attempt: 1 });
  await mac.outbox.markSending({ requestId });

  for (const [n, delayMs] of [1_000, 2_000, 2_000].entries()) {
    // When the Mac app's attempt fails.
    const before = Date.now();
    expect(await recordFailure(requestId, {})).toBe('retry_wait');
    const after = Date.now();

    // Then the request waits in retry_wait, for the attempt's reason, until the delay has passed.
    const waiting = await agent.outbox.status({ requestId });
    expect(waiting).toMatchObject({ status: 'retry_wait', reason: 'messages_error', attempts: expect.any(Array) });
    expect(waiting.attempts).toHaveLength(n + 1);
    const nextAttemptAt = Date.parse(waiting.nextAttemptAt ?? '');
    expect(nextAttemptAt).toBeGreaterThanOrEqual(before + delayMs);
    expect(nextAttemptAt).toBeLessThanOrEqual(after + delayMs);

    // And a claim before nextAttemptAt gets nothing, and changes nothing.
    expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false });
    expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'retry_wait', nextAttemptAt: waiting.nextAttemptAt });

    // And once it is due, the Mac app claims it for its next attempt.
    const claimed = await claimWhenDue(requestId);
    expect(claimed).toMatchObject({ claimed: true, attempt: n + 2 });
    expect(Date.now()).toBeGreaterThanOrEqual(nextAttemptAt);
    expect((await agent.outbox.status({ requestId })).nextAttemptAt).toBeNull();
    await mac.outbox.markSending({ requestId });
  }

  // When the last attempt fails too, the request ends failed, exhausted, with every attempt it made.
  expect(await recordFailure(requestId, { service: 'SMS' })).toBe('failed');
  const failed = await agent.outbox.status({ requestId });
  expect(failed).toMatchObject({ status: 'failed', reason: 'attempts_exhausted', nextAttemptAt: null, sentAt: null });
  expect(failed.attempts.map(({ n, result }) => ({ n, result }))).toEqual([1, 2, 3, 4].map((n) => ({ n, result: 'error' })));
  expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false });
});

test('a phone number switches to SMS after its iMessage attempts fail; an email or a chat never does @TS003', { timeout: 30_000 }, async () => {
  // Given small limits (2 attempts as iMessage), the group chat stored, and texts queued to a phone number, an email and
  // the group.
  await writeSendSettings(SMALL);
  await seedCloudCopy({ [GROUP]: { service: 'iMessage', isGroup: true, displayName: 'Soccer', participants: [{ handle: PHONE, name: null }], lastMessageAt: new Date(SENT_AT) } }, {});
  const recipients = [PHONE, EMAIL, GROUP];

  // When every attempt fails, each claim names the service of its attempt.
  const services = await Promise.all(recipients.map(async (to) => servicesClaimed(await queue(to), 4)));

  // Then the phone number's first two attempts are iMessage and the rest SMS; the email's and the group's all iMessage.
  expect(services).toEqual([
    ['iMessage', 'iMessage', 'SMS', 'SMS'],
    ['iMessage', 'iMessage', 'iMessage', 'iMessage'],
    ['iMessage', 'iMessage', 'iMessage', 'iMessage'],
  ]);
});

test('a phone number switches to SMS after its iMessage attempts fail, even when they failed on RCS or SMS rows @TS003 @errorPath', { timeout: 30_000 }, async () => {
  // Given small limits (2 attempts as iMessage), and a text queued to a phone number.
  await writeSendSettings(SMALL);
  const requestId = await queue(PHONE);

  // When its two iMessage attempts fail, the first on an RCS row and the second on an SMS row.
  for (const service of ['RCS', 'SMS'] as const) {
    const claimed = await claimWhenDue(requestId);
    expect(claimed).toMatchObject({ claimed: true, service: 'iMessage' });
    await mac.outbox.markSending({ requestId });
    expect(await recordFailure(requestId, { service, result: 'error', reason: 'send_error' })).toBe('retry_wait');
  }

  // Then its next attempt is claimed as SMS.
  expect(await claimWhenDue(requestId)).toMatchObject({ claimed: true, attempt: 3, service: 'SMS' });
});

test.each([
  { failure: 'no sent message found (no_match)', result: 'no_match', reason: 'no_match' },
  { failure: 'a sent message with an error (send_error)', result: 'error', reason: 'send_error' },
] as const)('$failure is retried too @TS005 @errorPath', async ({ result, reason }) => {
  // Given a queued text.
  const requestId = await queue(PHONE);

  // When its attempt fails that way.
  expect(await failAttempt(requestId, { result, reason })).toBe('retry_wait');

  // Then it waits to retry, for that reason, with that attempt.
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'retry_wait', reason, nextAttemptAt: expect.any(String), attempts: [{ n: 1, result }] });
});

test('a request keeps the limits it was created with when the settings change later @TS006', { timeout: 30_000 }, async () => {
  // Given a text queued under the default settings, and one under small limits.
  const byDefault = await queue(PHONE);
  await writeSendSettings(SMALL);
  const small = await queue(PHONE);

  // When the settings' limits change (F025: the backoff is read at each failure, so it stays small here).
  await writeSendSettings({ backoffBaseSeconds: SMALL.backoffBaseSeconds, backoffMaxSeconds: SMALL.backoffMaxSeconds, maxAttempts: 9, imessageAttemptsBeforeSms: 7 });

  // Then each request keeps the limits it was created with, and none copies the backoff.
  const [first, second] = await Promise.all([byDefault, small].map((requestId) => outboxFields(requestId)));
  expect(first).toMatchObject({ maxAttempts: 15, imessageAttemptsBeforeSms: 5 });
  expect(second).toMatchObject({ maxAttempts: SMALL.maxAttempts, imessageAttemptsBeforeSms: SMALL.imessageAttemptsBeforeSms });
  for (const fields of [first, second]) expect(Object.keys(fields ?? {})).not.toEqual(expect.arrayContaining(['backoffBaseSeconds']));

  // And the small one retries after 1 s doubling to 2 s, switches to SMS after its own 2 attempts, and ends after its own 4.
  const started = Date.now();
  expect(await servicesClaimed(small, 4)).toEqual(['iMessage', 'iMessage', 'SMS', 'SMS']);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(1_000 + 2_000 + 2_000);
  expect(elapsed).toBeLessThan(5_000 + 10_000);
  expect(await agent.outbox.status({ requestId: small })).toMatchObject({ status: 'failed', reason: 'attempts_exhausted' });
});

test('an attempt confirmed by an RCS message is recorded as RCS @TS007', async () => {
  // Given a text the Mac app is sending.
  const requestId = await queue(PHONE);
  await mac.outbox.claim({ requestId });
  await mac.outbox.markSending({ requestId });

  // When it records the attempt its RCS message confirmed.
  const attempt = { service: 'RCS', method: 'chat', at: SENT_AT, result: 'sent' } as const;
  expect(await mac.outbox.recordAttempt({ requestId, attempt, outcome: 'sent', sentMessageGuid: 'rcs-message-1' })).toEqual({ status: 'sent' });

  // Then the request is sent, its attempt on RCS.
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'sent', reason: null, attempts: [{ n: 1, service: 'RCS', result: 'sent' }] });
});

test('a claim answers the previous attempt\'s method, none on the first, and a ui attempt\'s reasons wait to retry @F014-TS006', { timeout: 30_000 }, async () => {
  // Given the bridge speaks API 8 or later, small limits, and a text queued to a phone number.
  expect(API_VERSION).toBeGreaterThanOrEqual(8);
  await writeSendSettings(SMALL);
  const requestId = await queue(PHONE);

  // When the Mac app claims its first attempt, the claim names no previous method.
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true, attempt: 1, lastMethod: null });
  await mac.outbox.markSending({ requestId });

  // And each later claim names the method of the attempt before it, whose reason the request waits for.
  const failures = [
    { method: 'participant', reason: 'messages_error' },
    { method: 'ui', reason: 'screen_locked' },
    { method: 'ui', reason: 'accessibility_denied' },
  ] as const;
  for (const [index, { method, reason }] of failures.entries()) {
    expect(await recordFailure(requestId, { method, reason })).toBe('retry_wait');
    expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'retry_wait', reason });
    expect(await claimWhenDue(requestId)).toMatchObject({ claimed: true, attempt: index + 2, lastMethod: method });
    await mac.outbox.markSending({ requestId });
  }

  // Then every attempt is recorded with its method.
  const { attempts } = await agent.outbox.status({ requestId });
  expect(attempts.map(({ method }) => method)).toEqual(['participant', 'ui', 'ui']);
});

async function clearAll(): Promise<void> {
  await clearOutbox();
  await clearCloudCopy();
  await deleteDocuments(await collectionDocuments('system'));
}
