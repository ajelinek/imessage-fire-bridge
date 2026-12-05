// The outbox as the Mac app and an agent call it in-process (appRouter.createCaller), lifted from retries.test.ts for
// F025's settings tests: an agent queues a text (F017, F019: its own text, or scheduled with a sendAt); the Mac app claims
// it, marks it sending and records a failed attempt, claims it again once it is due, and fails it attempt after attempt;
// and a request's stored integer fields. Kept apart from support.ts, which the daemon's tests import too: this module
// loads the bridge's router and Admin SDK.
import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { appRouter } from '../src/router.js';
import { outboxDocuments } from './support.js';

export type Service = 'iMessage' | 'SMS' | 'RCS';
export type Method = 'chat' | 'participant' | 'ui';
export type Failure = { service?: Service; method?: Method; result?: 'error' | 'no_match'; reason?: string };
/** When a queued request goes: none to send now, or a local sendAt (in its timezone, else the owner's). */
export type Schedule = { sendAt?: string; timezone?: string };
/** A queued request's text (QUEUED_TEXT unless given) and schedule. */
export type QueueOptions = Schedule & { text?: string };

export const QUEUED_TEXT = 'Running 10 min late, save me a seat';
// How long a due request may take to be claimed, past its nextAttemptAt.
const DUE_WAIT_MS = 5_000;

/** The agent's client id: the createdBy of every request agent queues. */
export const AGENT_CLIENT_ID = 'connector';

/** The Mac app's calls, and an agent's. */
export const mac = appRouter.createCaller({ uid: 'owner', clientId: 'mac-app', macApp: true });
export const agent = appRouter.createCaller({ uid: 'owner', clientId: AGENT_CLIENT_ID, macApp: false });

/** An agent queues a text to this recipient (queued, or with a sendAt scheduled when it is still ahead): its requestId. */
export async function queue(to: string, { text = QUEUED_TEXT, ...schedule }: QueueOptions = {}): Promise<string> {
  const requestId = randomUUID();
  const created = await agent.outbox.create({ requestId, to, text, ...schedule });
  if (schedule.sendAt === undefined) expect(created).toMatchObject({ status: 'queued' });
  return requestId;
}

/** An agent queues a text, and its first attempt finds no chat (no_match), so it waits to retry: its requestId. */
export async function queueRetryWait(to: string, options?: QueueOptions): Promise<string> {
  const requestId = await queue(to, options);
  expect(await failAttempt(requestId, { result: 'no_match', reason: 'no_match' })).toBe('retry_wait');
  return requestId;
}

/** The Mac app claims the request, marks it sending and records a failed attempt: the request's new status. */
export async function failAttempt(requestId: string, failure: Failure = {}): Promise<string> {
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true });
  await mac.outbox.markSending({ requestId });
  return recordFailure(requestId, failure);
}

/** The Mac app records the sending request's failed attempt (osascript failed, unless given): its new status. */
export async function recordFailure(requestId: string, { service = 'iMessage', method = 'chat', result = 'error', reason = 'messages_error' }: Failure): Promise<string> {
  const attempt = { service, method, at: Date.now(), result, ...(result === 'error' && { error: 'osascript exit 1 (-1728)' }) } as const;
  return (await mac.outbox.recordAttempt({ requestId, attempt, outcome: 'failed', reason })).status;
}

/** The Mac app's claim of the request once it is due, retried until then. */
export function claimWhenDue(requestId: string) {
  return vi.waitFor(
    async () => {
      const claimed = await mac.outbox.claim({ requestId });
      if (!claimed.claimed) throw new Error('the request is not due yet');
      return claimed;
    },
    { timeout: DUE_WAIT_MS, interval: 100 },
  );
}

/** The service each of this many attempts was claimed for, each attempt failing on it. */
export async function servicesClaimed(requestId: string, attempts: number): Promise<string[]> {
  const services: string[] = [];
  for (let n = 1; n <= attempts; n += 1) {
    const claimed = n === 1 ? await mac.outbox.claim({ requestId }) : await claimWhenDue(requestId);
    if (!claimed.claimed) throw new Error('the request was not claimed');
    services.push(claimed.service);
    await mac.outbox.markSending({ requestId });
    await recordFailure(requestId, { service: claimed.service });
  }
  return services;
}

/** The request's stored fields, as plain numbers where Firestore holds integers. */
export async function outboxFields(requestId: string): Promise<Record<string, unknown>> {
  const document = (await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${requestId}`));
  const fields = Object.entries(document?.fields ?? {}) as [string, { integerValue?: string }][];
  return Object.fromEntries(fields.flatMap(([field, value]) => (value.integerValue === undefined ? [] : [[field, Number(value.integerValue)]])));
}
