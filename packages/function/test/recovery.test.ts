// F015 (bridge side): crash-safe sending. A claimed or sending request whose lease has ended (claimedAt, or sendingAt,
// plus its claimLeaseSeconds, copied at create, 120 by default) is recovered by the Mac app's outbox.recover with what it
// found in chat.db. A claimed request goes back in the queue (no attempt counted) whatever was found: it was never sent,
// so any row is another send's. For a sending one, a clean row records it sent (unless another request was sent as that
// row: then it counts as none), an errored row a send_error attempt under F013's rule, and no row a no_match one that
// ends it unconfirmed (it may have gone out), never retried. A request whose lease has not ended, or that is not
// claimed or sending, is never recovered, nor one by a finding made for another status than its stored one (the Mac
// app's view of it out of date). The Mac app's calls are made here as it makes them (createCaller); no text is ever
// sent. TS006: the guards and each transition; API 9.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { appRouter } from '../src/router.js';
import { ASKED_BY_OWNER, clearSendState, outboxDocuments, seedCloudCopy, writeSendSettings } from './support.js';

const TEXT = 'Running 10 min late, save me a seat';
const PHONE = '+15551234567';
const SENT_GUID = 'recovered-message-1';
const ROW_AT = Date.UTC(2026, 11, 3, 16, 30);
// When the Mac app began sending, by its own clock (markSending's startedAt).
const STARTED_AT = ROW_AT - 1_000;
// The short lease these tests run with, and how long past it a recovery waits.
const LEASE_SECONDS = 1;
const PAST_LEASE_MS = LEASE_SECONDS * 1_000 + 300;
const CLEAN_ROW = { sentMessageGuid: SENT_GUID, service: 'iMessage', at: ROW_AT, error: false } as const;
const ERRORED_ROW = { ...CLEAN_ROW, error: true } as const;

const mac = appRouter.createCaller({ uid: 'owner', clientId: 'mac-app', macApp: true });
const agent = appRouter.createCaller({ uid: 'owner', clientId: 'connector', macApp: false });

beforeEach(clearSendState);
afterAll(clearSendState);

test('the bridge speaks API 9 or later, and a request copies claimLeaseSeconds at create: 120 by default, else the settings\' @TS006', async () => {
  expect(API_VERSION).toBeGreaterThanOrEqual(9);
  const byDefault = await queue();
  await writeSendSettings({ claimLeaseSeconds: 300 });
  const configured = await queue();
  await writeSendSettings({ claimLeaseSeconds: 5 });

  expect(await storedFields(byDefault)).toMatchObject({ claimLeaseSeconds: { integerValue: '120' } });
  expect(await storedFields(configured)).toMatchObject({ claimLeaseSeconds: { integerValue: '300' } });
});

test('only the Mac app may recover a request @TS006 @errorPath', async () => {
  const requestId = await claimed();
  await expect(agent.outbox.recover({ requestId, status: 'claimed', found: null })).rejects.toMatchObject({ code: 'FORBIDDEN' } satisfies Partial<TRPCError>);
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'claimed' });
});

test('a request neither claimed nor sending is never recovered: queued, retry_wait, sent, or none @TS006 @errorPath', { timeout: 30_000 }, async () => {
  // Given short leases, and requests queued, waiting to retry, and sent, each past its lease.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const queued = await queue();
  const waiting = await sending();
  await mac.outbox.recordAttempt({ requestId: waiting, attempt: { service: 'iMessage', method: 'chat', at: ROW_AT, result: 'no_match' }, outcome: 'failed', reason: 'no_match' });
  const sent = await sending();
  await mac.outbox.recordAttempt({ requestId: sent, attempt: { service: 'iMessage', method: 'chat', at: ROW_AT, result: 'sent' }, outcome: 'sent', sentMessageGuid: 'sent-message-1' });
  await delay(PAST_LEASE_MS);

  // When the Mac app tries to recover each (and one that does not exist), with or without a row.
  for (const [requestId, status] of [
    [queued, 'queued'],
    [waiting, 'retry_wait'],
    [sent, 'sent'],
  ] as const) {
    for (const found of [null, CLEAN_ROW]) expect(await mac.outbox.recover({ requestId, status: 'sending', found })).toEqual({ recovered: false, reason: 'not_recoverable' });
    // Then each is left where it was.
    expect(await agent.outbox.status({ requestId })).toMatchObject({ status });
  }
  expect(await mac.outbox.recover({ requestId: randomUUID(), status: 'claimed', found: null })).toEqual({ recovered: false, reason: 'not_recoverable' });
});

test('a claimed or sending request is not recovered before its lease ends @TS006 @errorPath', async () => {
  // Given the default 120 s lease, and a request claimed and one sending.
  const [isClaimed, isSending] = [await claimed(), await sending()];

  // When the Mac app tries to recover them at once, then each is left where it was, with no attempt.
  for (const [requestId, status] of [
    [isClaimed, 'claimed'],
    [isSending, 'sending'],
  ] as const) {
    for (const found of [null, CLEAN_ROW]) expect(await mac.outbox.recover({ requestId, status, found })).toEqual({ recovered: false, reason: 'not_expired' });
    expect(await agent.outbox.status({ requestId })).toMatchObject({ status, attempts: [] });
  }
});

test('a recovery made for another status than the stored one is declined and changes nothing @TS006 @errorPath', { timeout: 30_000 }, async () => {
  // Given a short lease, and a request claimed and one sending, each past its lease.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const [isClaimed, isSending] = [await claimed(), await sending()];
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers each by what it found for the other status (its view of the request out of date).
  for (const [requestId, stored, madeFor, found] of [
    [isClaimed, 'claimed', 'sending', CLEAN_ROW],
    [isSending, 'sending', 'claimed', null],
  ] as const) {
    expect(await mac.outbox.recover({ requestId, status: madeFor, found })).toEqual({ recovered: false, reason: 'status_changed' });
    // Then each is left where it was, with no attempt and its in-flight fields as they were.
    expect(await agent.outbox.status({ requestId })).toMatchObject({ status: stored, reason: null, sentMessageGuid: null, attempts: [] });
  }
  expect(await storedTimeMs(isSending, 'sendingStartedAt')).toBe(STARTED_AT);
  expect(await storedFields(isClaimed)).toMatchObject({ claimedAt: { timestampValue: expect.any(String) } });
});

test.each([
  { finding: 'no row', found: null },
  { finding: 'a clean row', found: CLEAN_ROW },
  { finding: 'an errored row', found: ERRORED_ROW },
] as const)('a claimed request with $finding goes back to the queue after its lease, with no attempt counted @TS006', { timeout: 30_000 }, async ({ found }) => {
  // Given a short lease, and a claimed request past it (never marked sending, so never sent by this claim).
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const requestId = await claimed();
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers it with that finding.
  expect(await mac.outbox.recover({ requestId, status: 'claimed', found })).toEqual({ recovered: true, status: 'queued' });

  // Then it is queued again, unclaimed, with no attempt, and its next claim is its first attempt.
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'queued', reason: null, attempts: [] });
  expect(await storedFields(requestId)).toMatchObject({ claimedAt: { nullValue: null } });
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true, attempt: 1 });
});

test('a sending request with a clean row is recorded sent as that row, through the method it was sending by @TS006', { timeout: 30_000 }, async () => {
  // Given a short lease, and a request the Mac app was sending as a participant, past its lease.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const requestId = await sending('participant');
  expect(await storedFields(requestId)).toMatchObject({
    sendingAt: { timestampValue: expect.any(String) },
    sendingMethod: { stringValue: 'participant' },
    sendingStartedAt: { timestampValue: expect.any(String) },
  });
  expect(await storedTimeMs(requestId, 'sendingStartedAt')).toBe(STARTED_AT);
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers it with the clean row it found, on SMS.
  expect(await mac.outbox.recover({ requestId, status: 'sending', found: { ...CLEAN_ROW, service: 'SMS' } })).toEqual({ recovered: true, status: 'sent' });

  // Then it is sent as that row, with one attempt by that method on the row's service, and its in-flight fields cleared.
  expect(await agent.outbox.status({ requestId })).toMatchObject({
    status: 'sent',
    reason: null,
    sentMessageGuid: SENT_GUID,
    sentAt: expect.any(String),
    attempts: [{ n: 1, service: 'SMS', method: 'participant', result: 'sent', at: new Date(ROW_AT).toISOString() }],
  });
  expect(await storedFields(requestId)).toMatchObject({ sendingAt: { nullValue: null }, sendingMethod: { nullValue: null }, sendingStartedAt: { nullValue: null } });
});

test('a sending request whose only row is the one another request was sent as ends unconfirmed @TS006 @errorPath', { timeout: 30_000 }, async () => {
  // Given a short lease, a request sent as the row, and another with the same text, sending, past its lease.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const first = await sending();
  await mac.outbox.recordAttempt({ requestId: first, attempt: { service: 'iMessage', method: 'chat', at: ROW_AT, result: 'sent' }, outcome: 'sent', sentMessageGuid: SENT_GUID });
  const requestId = await sending();
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers it with that row.
  expect(await mac.outbox.recover({ requestId, status: 'sending', found: CLEAN_ROW })).toEqual({ recovered: true, status: 'unconfirmed' });

  // Then it counts as no row: a no_match attempt, unconfirmed; the first request is still sent as the row.
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'unconfirmed', reason: 'no_match', sentMessageGuid: null, attempts: [{ n: 1, result: 'no_match' }] });
  expect(await agent.outbox.status({ requestId: first })).toMatchObject({ status: 'sent', sentMessageGuid: SENT_GUID });
});

test('a recovered send whose message is synced and delivered already is delivered @TS006', { timeout: 30_000 }, async () => {
  // Given a short lease, a sending request past it, and its message stored, delivered.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const requestId = await sending();
  await seedCloudCopy({}, { [SENT_GUID]: { chatGuid: 'iMessage;-;+15551234567', isFromMe: true, text: TEXT, sentAt: new Date(ROW_AT), deliveredAt: new Date(ROW_AT + 1_000) } });
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers it with that row, then it is delivered.
  expect(await mac.outbox.recover({ requestId, status: 'sending', found: CLEAN_ROW })).toEqual({ recovered: true, status: 'delivered' });
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'delivered', sentMessageGuid: SENT_GUID, deliveredAt: expect.any(String) });
});

test.each([
  { finding: 'no row', found: null, result: 'no_match', reason: 'no_match', status: 'unconfirmed', nextAttemptAt: null },
  { finding: 'an errored row', found: ERRORED_ROW, result: 'error', reason: 'send_error', status: 'retry_wait', nextAttemptAt: expect.any(String) },
] as const)('a sending request with $finding gets a $reason attempt after its lease, and is then $status @TS006 @errorPath', { timeout: 30_000 }, async ({ found, result, reason, status, nextAttemptAt }) => {
  // Given a short lease, and a request the Mac app was sending, past its lease.
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS });
  const requestId = await sending();
  await delay(PAST_LEASE_MS);

  // When the Mac app recovers it with that finding.
  expect(await mac.outbox.recover({ requestId, status: 'sending', found })).toEqual({ recovered: true, status });

  // Then one attempt is recorded for that reason, by the method it was sending by: with no row it may have gone out, so
  // it ends unconfirmed, never retried; an errored row waits to retry.
  const attempt = { n: 1, service: 'iMessage', method: 'chat', result, at: new Date(found === null ? STARTED_AT : ROW_AT).toISOString() };
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status, reason, nextAttemptAt, attempts: [attempt] });
  expect(await storedFields(requestId)).toMatchObject({ sendingAt: { nullValue: null }, sendingMethod: { nullValue: null } });
});

test('a recovered sending request\'s failure on its last attempt ends it failed, exhausted @TS006 @errorPath', { timeout: 30_000 }, async () => {
  await writeSendSettings({ claimLeaseSeconds: LEASE_SECONDS, maxAttempts: 1 });
  const requestId = await sending();
  await delay(PAST_LEASE_MS);

  expect(await mac.outbox.recover({ requestId, status: 'sending', found: ERRORED_ROW })).toEqual({ recovered: true, status: 'failed' });
  expect(await agent.outbox.status({ requestId })).toMatchObject({ status: 'failed', reason: 'attempts_exhausted', attempts: [{ n: 1, result: 'error' }] });
});

/** An agent queues a text to a phone number: its requestId. */
async function queue(): Promise<string> {
  const requestId = randomUUID();
  expect(await agent.outbox.create({ requestId, to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ status: 'queued' });
  return requestId;
}

/** A queued text the Mac app claimed: its requestId. */
async function claimed(): Promise<string> {
  const requestId = await queue();
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true });
  return requestId;
}

/** A queued text the Mac app claimed and marked sending at STARTED_AT (its clock), by this method: its requestId. */
async function sending(method: 'chat' | 'participant' | 'ui' = 'chat'): Promise<string> {
  const requestId = await claimed();
  expect(await mac.outbox.markSending({ requestId, method, startedAt: STARTED_AT })).toEqual({ status: 'sending' });
  return requestId;
}

/** The request's stored fields, as the Firestore emulator gives them. */
async function storedFields(requestId: string): Promise<Record<string, unknown>> {
  const document = (await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${requestId}`));
  return document?.fields ?? {};
}

/** One of the request's stored times, epoch ms. */
async function storedTimeMs(requestId: string, field: string): Promise<number> {
  const value = (await storedFields(requestId))[field] as { timestampValue: string };
  return Date.parse(value.timestampValue);
}
