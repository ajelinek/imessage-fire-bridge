// F019 (bridge side): pause all sends. The owner's Mac app pauses and resumes every send (settings.setSendsPaused, the
// Mac app's only); any signed-in client reads the state (settings.sendsPaused), and agents see it through the read-only
// MCP tool sending_paused, never a tool that changes it. While paused, requests are still accepted (queued, or scheduled)
// and wait: the Mac app's claim, which starts every attempt (the first, a retry, a scheduled one come due), claims nothing
// and answers paused, so a pause stops sends already in retry. Cancelling still works while paused. Resuming lets the
// claim take them again. The Mac app's calls are made here as it makes them (createCaller). TS001-TS004.
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { localOfInstant } from '../src/local-time.js';
import { TRUST_NOTICE } from '../src/mcp.js';
import { agent as agentCaller, mac, queue, queueRetryWait } from './outbox-calls.js';
import {
  ASKED_BY_OWNER,
  clearOutbox,
  collectionDocuments,
  connectAsOwner,
  connectMcp,
  type Connection,
  deleteDocuments,
  freshAccessToken,
  outboxDocuments,
  readToolAs,
  writeFirestoreDocument,
} from './support.js';

const TEXT = 'Running late, start without me';
const PHONE = '+15551234567';
const UTC = 'UTC';
const HOUR_MS = 60 * 60 * 1_000;
// How far a pausedAt may be from the test's own clock (the emulator runs on the same machine).
const CLOCK_SLACK_MS = 5_000;
const NOT_PAUSED = { sendsPaused: false, pausedAt: null };

let agent: Connection;

beforeAll(async () => {
  agent = await connectAsOwner();
});

beforeEach(clearAll);
afterAll(clearAll);

test('the owner pauses all sends, agents see it, and resuming clears it, other settings kept @TS001 @happyPath', async () => {
  // Given the owner's zone and send limits are set, and sending is not paused.
  await writeFirestoreDocument('system/settings', {
    data: { mapValue: { fields: { ownerTimezone: { stringValue: 'America/Chicago' }, maxAttempts: { integerValue: '7' } } } },
  });
  expect(await readToolAs(agent, 'sending_paused', {})).toEqual({ notice: TRUST_NOTICE, ...NOT_PAUSED });

  // When the Mac app pauses sending.
  const before = Date.now();
  const paused = await mac.settings.setSendsPaused({ paused: true });

  // Then it answers paused, since now, and an agent's sending_paused shows the same.
  expect(paused).toEqual({ sendsPaused: true, pausedAt: expect.any(String) });
  const pausedAt = Date.parse(paused.pausedAt ?? '');
  expect(pausedAt).toBeGreaterThanOrEqual(before - CLOCK_SLACK_MS);
  expect(pausedAt).toBeLessThanOrEqual(Date.now() + CLOCK_SLACK_MS);
  expect(await readToolAs(agent, 'sending_paused', {})).toEqual({ notice: TRUST_NOTICE, ...paused });
  expect(await agentCaller.settings.sendsPaused()).toEqual(paused);

  // When it pauses again, the pause keeps its first pausedAt.
  expect(await mac.settings.setSendsPaused({ paused: true })).toEqual(paused);

  // When it resumes, sending is not paused, with no pausedAt, for the agent too.
  expect(await mac.settings.setSendsPaused({ paused: false })).toEqual(NOT_PAUSED);
  expect(await readToolAs(agent, 'sending_paused', {})).toEqual({ notice: TRUST_NOTICE, ...NOT_PAUSED });

  // And the other settings are kept.
  const settings = (await collectionDocuments('system')).find(({ name }) => name.endsWith('/system/settings'));
  expect(settings?.fields?.['data']).toMatchObject({ mapValue: { fields: { ownerTimezone: { stringValue: 'America/Chicago' }, maxAttempts: { integerValue: '7' } } } });
});

test('agents can see the pause but never change it @TS002 @errorPath', async () => {
  // Given sending is paused.
  const paused = await mac.settings.setSendsPaused({ paused: true });

  // Then the agent's tools include sending_paused, read-only, and no tool that pauses or resumes.
  const client = await connectMcp(await freshAccessToken(agent));
  const { tools } = await client.listTools().finally(() => client.close());
  const pauseTools = tools.filter(({ name }) => /paus|resum/i.test(name));
  expect(pauseTools.map(({ name }) => name)).toEqual(['sending_paused']);
  expect(pauseTools[0]?.annotations).toMatchObject({ readOnlyHint: true });
  // And send_text and list_pending_sends tell the agent that requests wait while paused, and where to check.
  for (const name of ['send_text', 'list_pending_sends']) expect(tools.find((tool) => tool.name === name)?.description).toMatch(/sending_paused/);

  // And any client but the Mac app is refused (FORBIDDEN) when it tries to resume.
  await expect(agentCaller.settings.setSendsPaused({ paused: false })).rejects.toMatchObject({ code: 'FORBIDDEN' });

  // And sending is still paused, as it was.
  expect(await mac.settings.sendsPaused()).toEqual(paused);
  // The bridge speaks API 15 or later.
  expect(API_VERSION).toBeGreaterThanOrEqual(15);
});

test('while paused, requests are accepted and wait; the claim takes nothing until the owner resumes @TS003 @happyPath', async () => {
  // Given sending is paused.
  await mac.settings.setSendsPaused({ paused: true });

  // When an agent sends a text and schedules one an hour ahead.
  const queued = await readToolAs(agent, 'send_text', { to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER });
  const scheduled = await readToolAs(agent, 'send_text', { to: PHONE, text: TEXT, sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC, askedBy: ASKED_BY_OWNER });

  // Then both are accepted, queued and scheduled.
  expect(queued).toMatchObject({ status: 'queued' });
  expect(scheduled).toMatchObject({ status: 'scheduled' });
  const requestId = String(queued['requestId']);

  // And the Mac app's claim of the queued one takes nothing and says sending is paused; it stays queued, with no attempt.
  expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false, paused: true });
  expect(await agentCaller.outbox.status({ requestId })).toMatchObject({ status: 'queued', attempts: [] });

  // When the owner resumes, the claim takes it, as its first attempt.
  await mac.settings.setSendsPaused({ paused: false });
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true, attempt: 1, text: TEXT });
});

test('a pause stops a send already in retry and holds a scheduled send come due; cancelling still works @TS004', async () => {
  // Given a request waiting to retry whose nextAttemptAt has come, and a scheduled one whose sendAt has come.
  const retrying = await queueRetryWait(PHONE, { text: TEXT });
  await writeFirestoreDocument(`outbox/${retrying}`, { nextAttemptAt: { timestampValue: new Date(Date.now() - 1_000).toISOString() } });
  const due = await queue(PHONE, { text: TEXT, sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
  await writeFirestoreDocument(`outbox/${due}`, { sendAt: { timestampValue: new Date(Date.now() - 1_000).toISOString() } });

  // When sending is paused.
  await mac.settings.setSendsPaused({ paused: true });

  // Then the claim of either takes nothing and says paused, and each keeps its status and attempts.
  for (const requestId of [retrying, due]) expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false, paused: true });
  expect(await agentCaller.outbox.status({ requestId: retrying })).toMatchObject({ status: 'retry_wait', attempts: [{ n: 1 }] });
  expect(await agentCaller.outbox.status({ requestId: due })).toMatchObject({ status: 'scheduled', attempts: [] });

  // And while paused the agent that queued it can still cancel one; a request that is not due is declined as before, not
  // as paused.
  expect(await agentCaller.outbox.cancel({ requestId: retrying })).toMatchObject({ changed: true, status: 'cancelled' });
  expect(await mac.outbox.claim({ requestId: retrying })).toEqual({ claimed: false });

  // When the owner resumes, the scheduled one is claimed.
  await mac.settings.setSendsPaused({ paused: false });
  expect(await mac.outbox.claim({ requestId: due })).toMatchObject({ claimed: true, attempt: 1 });
  expect((await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${retrying}`))?.fields?.['status']).toEqual({ stringValue: 'cancelled' });
});

async function clearAll(): Promise<void> {
  await clearOutbox();
  await deleteDocuments(await collectionDocuments('system'));
}
