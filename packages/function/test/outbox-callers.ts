// The Mac app's and an agent's tRPC calls as the bridge's router takes them (createCaller), and the outbox requests the
// outbox tests set up through them: a queued (or scheduled) text, and one waiting to retry after a failed attempt. Shared
// by pending-sends.test.ts (F017) and pause.test.ts (F019). Not re-exported by support.ts, which the daemon's tests also
// import, so they never load the router.
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { appRouter } from '../src/router.js';

/** The agent's client id: the createdBy of every request agentCaller queues. */
export const AGENT_CLIENT_ID = 'connector';

/** The owner's Mac app, and an agent (AGENT_CLIENT_ID), calling the router as the bridge would. */
export const mac = appRouter.createCaller({ uid: 'owner', clientId: 'mac-app', macApp: true });
export const agentCaller = appRouter.createCaller({ uid: 'owner', clientId: AGENT_CLIENT_ID, macApp: false });

/** The recipient and text of a request a test queues. */
export type QueuedText = { to: string; text: string };
/** When a queued request goes: none to send now, or a local sendAt (in its timezone, else the owner's). */
export type Schedule = { sendAt?: string; timezone?: string };

// A first attempt that found no chat: it fails, so the request waits to retry.
const NO_MATCH = { service: 'iMessage', method: 'chat', at: Date.now(), result: 'no_match' } as const;

/** The agent queues this text (scheduled with a sendAt): its requestId. */
export async function queueText(send: QueuedText, schedule: Schedule = {}): Promise<string> {
  const requestId = randomUUID();
  await agentCaller.outbox.create({ requestId, ...send, ...schedule });
  return requestId;
}

/** This text queued, and its first attempt failed (no_match), so it waits to retry: its requestId. */
export async function retryWaitText(send: QueuedText): Promise<string> {
  const requestId = await queueText(send);
  await mac.outbox.claim({ requestId });
  await mac.outbox.markSending({ requestId, method: 'chat', startedAt: Date.now() });
  expect(await mac.outbox.recordAttempt({ requestId, attempt: NO_MATCH, outcome: 'failed', reason: 'no_match' })).toEqual({ status: 'retry_wait' });
  return requestId;
}
