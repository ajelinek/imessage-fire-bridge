// F021 (bridge side): the send history. An agent reads every send request, newest first by creation, whatever its
// status (list_send_history), and the Mac app reads the same through outbox.history: each entry is the request as
// send_status shows it, with its own text (the only text in history; attempts carry no bodies) and the app that
// requested it (requestedBy: the id the Connected Apps list names it by, its name and whether it is revoked; never its raw
// client_id), and for an edited one the app that last edited it and when (editedBy, editedAt). History is the outbox
// itself, so reading it writes nothing. The Mac app's calls are made here as it makes them (createCaller). TS001-TS006.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { TRUST_NOTICE } from '../src/mcp.js';
import { appRouter } from '../src/router.js';
import {
  ASKED_BY_OWNER,
  clearCloudCopy,
  clearOutbox,
  clientRecordId,
  type Connection,
  connectWith,
  listedAppIds,
  MCP_URL,
  outboxDocuments,
  ownerIdToken,
  PUBLIC_BASE_URL,
  readToolAs,
  restFields,
  revokeListedApp,
  seedCloudCopy,
  toolResultAs,
  toolText,
  writeFirestoreDocument,
} from './support.js';

const TEXT = 'Pick up the cake at 5';
const SYNCED_TEXT = 'A different text the sync stored for that message';
const PHONE = '+15551234567';
const CHAT = 'iMessage;-;+15551234567';
const LONDON = 'Europe/London';
const AHEAD = `${new Date().getUTCFullYear() + 2}-01-15`;
const SENT_AT = Date.parse('2026-12-01T15:41:07.000Z');
// The keys of a history entry, and of an attempt in it.
const ENTRY_KEYS = [
  'askedBy',
  'attempts',
  'createdAt',
  'deliveredAt',
  'localSendAt',
  'nextAttemptAt',
  'reason',
  'requestId',
  'requestedBy',
  'sendAt',
  'sentAt',
  'sentMessageGuid',
  'status',
  'text',
  'timezone',
  'to',
  'updatedAt',
];
const ATTEMPT_KEYS = ['at', 'error', 'method', 'n', 'result', 'service'];
// A failed request's attempts as the bridge stores them: iMessage errors, then an SMS one.
const FAILED_ATTEMPTS = [
  { n: 1, service: 'iMessage', method: 'participant', at: SENT_AT, result: 'error', error: 'send_error' },
  { n: 2, service: 'iMessage', method: 'ui', at: SENT_AT + 60_000, result: 'error', error: 'screen_locked' },
  { n: 3, service: 'SMS', method: 'participant', at: SENT_AT + 120_000, result: 'error', error: 'send_error' },
];

type Entry = Record<string, unknown> & { requestId: string; attempts: Record<string, unknown>[]; requestedBy: Record<string, unknown> };
/** The requests seedHistory makes, by status, and in the order they were created. */
type Seeded = { ids: Record<string, string>; created: string[] };

const MAC_APP = 'mac-app';
const mac = appRouter.createCaller({ uid: 'owner', clientId: MAC_APP, macApp: true });

let agentOne: Connection;
let agentTwo: Connection;

beforeAll(async () => {
  const idToken = await ownerIdToken();
  agentOne = await connectWith(idToken, MCP_URL, 'Agent One');
  agentTwo = await connectWith(idToken, MCP_URL, 'Agent Two');
});

beforeEach(clearAll);
afterAll(clearAll);

test('an agent reads the send history newest first, every status, with attempts, schedule and requesting app @TS001 @happyPath', async () => {
  // Given requests created one after another by two agents and the Mac app, in every kind of status.
  const { ids, created } = await seedHistory();

  // When an agent reads the send history.
  const history = await readToolAs(agentOne, 'list_send_history', {});

  // Then every request is listed, newest first by creation, with the trust notice and no more to read.
  const sends = history['sends'] as Entry[];
  expect(sends.map(({ requestId }) => requestId)).toEqual([...created].reverse());
  expect(history).toMatchObject({ notice: TRUST_NOTICE, hasMore: false });
  const entry = (status: string) => sends.find(({ requestId }) => requestId === ids[status]);

  // And a sent one carries its recipient, own text, times, Messages ID, its attempt and the agent that asked for it.
  expect(entry('sent')).toEqual({
    requestId: ids['sent'],
    to: PHONE,
    text: TEXT,
    status: 'sent',
    reason: null,
    createdAt: expect.any(String),
    updatedAt: expect.any(String),
    sentAt: expect.any(String),
    deliveredAt: null,
    sentMessageGuid: 'guid-sent',
    nextAttemptAt: null,
    sendAt: null,
    localSendAt: null,
    timezone: null,
    attempts: [{ n: 1, service: 'iMessage', method: 'chat', at: new Date(SENT_AT).toISOString(), result: 'sent' }],
    requestedBy: { id: clientRecordId(agentOne.clientId), name: 'Agent One', revoked: false },
    askedBy: ASKED_BY_OWNER,
  });
  // And a delivered one its delivery time; a failed one its reason and every attempt in order, the SMS one included.
  expect(entry('delivered')).toMatchObject({ status: 'delivered', deliveredAt: expect.any(String), sentMessageGuid: 'guid-delivered' });
  expect(entry('failed')).toMatchObject({
    status: 'failed',
    reason: 'attempts_exhausted',
    attempts: FAILED_ATTEMPTS.map(({ at, ...attempt }) => ({ ...attempt, at: new Date(at).toISOString() })),
    requestedBy: { name: 'Agent Two', revoked: false },
  });
  // And a retry its reason and next attempt; a scheduled one its schedule; a queued and a cancelled one their status.
  expect(entry('retry_wait')).toMatchObject({ status: 'retry_wait', reason: 'no_match', nextAttemptAt: expect.any(String), attempts: [{ n: 1, result: 'no_match' }] });
  // And an unconfirmed one (it may have been sent) its reason and attempt, with no next attempt.
  expect(entry('unconfirmed')).toMatchObject({ status: 'unconfirmed', reason: 'no_match', nextAttemptAt: null, sentAt: null, attempts: [{ n: 1, result: 'no_match' }] });
  expect(entry('scheduled')).toMatchObject({ status: 'scheduled', sendAt: `${AHEAD}T09:00:00.000Z`, localSendAt: `${AHEAD}T09:00:00`, timezone: LONDON, attempts: [] });
  expect(entry('queued')).toMatchObject({ status: 'queued', attempts: [], requestedBy: { id: clientRecordId(MAC_APP), name: null, revoked: false } });
  expect(entry('cancelled')).toMatchObject({ status: 'cancelled', text: TEXT });
});

test('the history pages by limit and before, and refuses bad paging @TS002', async () => {
  // Given five requests created one after another.
  const created: string[] = [];
  for (let n = 0; n < 5; n += 1) created.push(await queueAs(agentOne.clientId));
  const newest = [...created].reverse();

  // When an agent asks for three, it gets the three newest, and more to read.
  const first = await readToolAs(agentOne, 'list_send_history', { limit: 3 });
  expect(requestIds(first)).toEqual(newest.slice(0, 3));
  expect(first['hasMore']).toBe(true);

  // And the page before the third gives the rest, with no overlap, and nothing more.
  const second = await readToolAs(agentOne, 'list_send_history', { limit: 3, before: newest[2] });
  expect(requestIds(second)).toEqual(newest.slice(3));
  expect(second['hasMore']).toBe(false);

  // And a limit outside 1-100, or a before that is no UUID, is a tool error quoting none of it (the MCP SDK checks the
  // schema before the procedure runs, as for edit_send), and so is the Mac app's call (BAD_REQUEST).
  for (const args of [{ limit: 0 }, { limit: 101 }, { before: 'not-a-request' }]) {
    const invalid = await toolResultAs(agentOne, 'list_send_history', args);
    expect(invalid.isError).toBe(true);
    expect(toolText(invalid)).not.toContain('not-a-request');
    await expect(mac.outbox.history(args)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  }
  // And a before that names no request is not found.
  const unknown = await toolResultAs(agentOne, 'list_send_history', { before: randomUUID() });
  expect([unknown.isError, toolText(unknown)]).toEqual([true, 'No send request with that requestId.']);
});

test('an unexplained send traces to the app that created it, revoked or gone @TS003 @happyPath', async () => {
  // Given an agent connected as "Mystery Agent" queues a text, and the Mac app lists the connected apps.
  const idToken = await ownerIdToken();
  const mystery = await connectWith(idToken, MCP_URL, 'Mystery Agent');
  const app = await connectWith(idToken, PUBLIC_BASE_URL);
  const { requestId } = (await readToolAs(mystery, 'send_text', { to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER })) as { requestId: string };

  // When the owner reads the history, its entry names that app by the id the Connected Apps list has for it.
  const traced = await entryOf(requestId);
  const mysteryId = clientRecordId(mystery.clientId);
  expect(traced.requestedBy).toEqual({ id: mysteryId, name: 'Mystery Agent', revoked: false });
  expect(await listedAppIds(app)).toContain(mysteryId);

  // When the owner revokes that app, its old send still names it, now revoked.
  await revokeListedApp(app, mysteryId);
  expect((await entryOf(requestId)).requestedBy).toEqual({ id: mysteryId, name: 'Mystery Agent', revoked: true });

  // And a request whose creator has no record names the id the record would have, with no name.
  const orphan = await queueAs('client-with-no-record');
  expect((await entryOf(orphan)).requestedBy).toEqual({ id: clientRecordId('client-with-no-record'), name: null, revoked: false });

  // And a request stored with no creator at all still lists, as an unknown app, in history and pending sends alike.
  const creatorless = await queueAs('client-later-dropped');
  await writeFirestoreDocument(`outbox/${creatorless}`, {}, ['createdBy']);
  const unknown = { id: 'unknown', name: null, revoked: false };
  expect((await entryOf(creatorless)).requestedBy).toEqual(unknown);
  expect((await mac.outbox.listPending({})).sends.find((send) => send.requestId === creatorless)?.requestedBy).toEqual(unknown);
});

test('history holds no text beyond the request\'s own and no attempt bodies @TS004', async () => {
  // Given every kind of request, one delivered as a message the sync stored with another text.
  const { ids } = await seedHistory();

  const sends = (await readToolAs(agentOne, 'list_send_history', {}))['sends'] as Entry[];

  for (const entry of sends) {
    // Each entry has exactly the contract's keys: no raw client_id, text hash, limits, claim or lease fields.
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    // And its only text is the request's own.
    expect(entry['text']).toBe(TEXT);
    expect(JSON.stringify(entry)).not.toContain(SYNCED_TEXT);
    for (const { clientId } of [agentOne, agentTwo]) expect(JSON.stringify(entry)).not.toContain(clientId);
    // And each attempt has only its number, service, method, time, result and (failed) error.
    for (const attempt of entry.attempts) {
      expect(ATTEMPT_KEYS).toEqual(expect.arrayContaining(Object.keys(attempt)));
      if (attempt['result'] === 'sent') expect(attempt).not.toHaveProperty('error');
    }
  }
  expect(sends.find(({ requestId }) => requestId === ids['delivered'])).toMatchObject({ text: TEXT, status: 'delivered' });
});

test('the Mac app reads the same history through outbox.history, which writes nothing; the bridge speaks API 12 @TS005', async () => {
  expect(API_VERSION).toBeGreaterThanOrEqual(12);
  await seedHistory();
  const before = await outboxUpdates();

  const { notice: _notice, ...agentView } = await readToolAs(agentOne, 'list_send_history', {});
  expect(await mac.outbox.history({})).toEqual(agentView);
  await expect(mac.outbox.history({ before: randomUUID() })).rejects.toMatchObject({ code: 'NOT_FOUND' });

  expect(await outboxUpdates()).toEqual(before);
});

test('an edited request names the app that last edited it and when, in the history and its status; an unedited one names none @TS006', async () => {
  // Given a request agent one queued and then rescheduled, one agent two queued that the Mac app then edited, and one
  // never edited.
  const byAgent = await queueAs(agentOne.clientId, { sendAt: `${AHEAD}T09:00`, timezone: LONDON });
  await callerFor(agentOne.clientId).outbox.edit({ requestId: byAgent, sendAt: `${AHEAD}T10:00` });
  const byMac = await queueAs(agentTwo.clientId, { sendAt: `${AHEAD}T09:00`, timezone: LONDON });
  await mac.outbox.edit({ requestId: byMac, text: 'Pick up the cake at 6' });
  const unedited = await queueAs(agentTwo.clientId);

  // Then the history names each editor as it names a requesting app, with the edit time, never a raw client_id.
  const agentEdit = { editedBy: { id: clientRecordId(agentOne.clientId), name: 'Agent One', revoked: false }, editedAt: expect.any(String) };
  const macEdit = { editedBy: { id: clientRecordId(MAC_APP), name: null, revoked: false }, editedAt: expect.any(String) };
  expect(await entryOf(byAgent)).toMatchObject(agentEdit);
  expect(await entryOf(byMac)).toMatchObject({ ...macEdit, requestedBy: { name: 'Agent Two' } });
  const history = JSON.stringify(await readToolAs(agentOne, 'list_send_history', {}));
  for (const { clientId } of [agentOne, agentTwo]) expect(history).not.toContain(clientId);
  // And an unedited one has only the usual keys.
  expect(Object.keys(await entryOf(unedited)).sort()).toEqual(ENTRY_KEYS);

  // And send_status says the same.
  expect(await readToolAs(agentTwo, 'send_status', { requestId: byMac })).toMatchObject(macEdit);
  expect(await readToolAs(agentTwo, 'send_status', { requestId: byAgent })).toMatchObject(agentEdit);
  expect(await readToolAs(agentTwo, 'send_status', { requestId: unedited })).not.toHaveProperty('editedBy');
});

/**
 * Requests created one after another, one per status: sent (with its attempt and Messages ID) and delivered (its
 * message stored by the sync with another text) by agent one, failed (attempts exhausted, an SMS attempt among them) and
 * retry_wait and unconfirmed by agent two, scheduled and cancelled by agent one, and queued by the Mac app.
 */
async function seedHistory(): Promise<Seeded> {
  const ids: Record<string, string> = {};
  const created: string[] = [];
  const make = async (status: string, creator: string, schedule: { sendAt?: string; timezone?: string } = {}) => {
    const requestId = await queueAs(creator, schedule);
    ids[status] = requestId;
    created.push(requestId);
    return requestId;
  };
  await seedCloudCopy({}, { 'guid-delivered': { chatGuid: CHAT, isFromMe: true, text: SYNCED_TEXT, sentAt: new Date(SENT_AT), deliveredAt: new Date(SENT_AT + 1_000) } });
  await sendAs(await make('sent', agentOne.clientId), 'guid-sent');
  await sendAs(await make('delivered', agentOne.clientId), 'guid-delivered');
  const failed = await make('failed', agentTwo.clientId);
  await writeFirestoreDocument(`outbox/${failed}`, restFields({ status: 'failed', reason: 'attempts_exhausted', attempts: FAILED_ATTEMPTS.map(({ at, ...attempt }) => ({ ...attempt, at: new Date(at) })) }));
  await noMatchAs(await make('retry_wait', agentTwo.clientId), 'failed');
  await noMatchAs(await make('unconfirmed', agentTwo.clientId), 'unconfirmed');
  await make('scheduled', agentOne.clientId, { sendAt: `${AHEAD}T09:00`, timezone: LONDON });
  await make('queued', MAC_APP);
  await callerFor(agentOne.clientId).outbox.cancel({ requestId: await make('cancelled', agentOne.clientId) });
  return { ids, created };
}

/** This client queues a text to PHONE (scheduled with a sendAt), as outbox.create takes it: its requestId. */
async function queueAs(clientId: string, schedule: { sendAt?: string; timezone?: string } = {}): Promise<string> {
  const requestId = randomUUID();
  await callerFor(clientId).outbox.create({ requestId, to: PHONE, text: TEXT, ...schedule, askedBy: ASKED_BY_OWNER });
  return requestId;
}

/** The Mac app sends the request in its chat, as this message. */
async function sendAs(requestId: string, sentMessageGuid: string): Promise<void> {
  await mac.outbox.claim({ requestId });
  await mac.outbox.markSending({ requestId, method: 'chat', startedAt: SENT_AT });
  await mac.outbox.recordAttempt({ requestId, attempt: { service: 'iMessage', method: 'chat', at: SENT_AT, result: 'sent' }, outcome: 'sent', sentMessageGuid });
}

/** The Mac app's first attempt finds no sent row (no_match): recorded failed, the request waits to retry; unconfirmed, it ends so. */
async function noMatchAs(requestId: string, outcome: 'failed' | 'unconfirmed'): Promise<void> {
  await mac.outbox.claim({ requestId });
  await mac.outbox.markSending({ requestId, method: 'chat', startedAt: SENT_AT });
  const recorded = await mac.outbox.recordAttempt({ requestId, attempt: { service: 'iMessage', method: 'chat', at: SENT_AT, result: 'no_match' }, outcome, reason: 'no_match' });
  expect(recorded).toEqual({ status: outcome === 'failed' ? 'retry_wait' : 'unconfirmed' });
}

function callerFor(clientId: string) {
  return appRouter.createCaller({ uid: 'owner', clientId, macApp: clientId === MAC_APP });
}

/** The request's entry in the history, as agent one reads it. */
async function entryOf(requestId: string): Promise<Entry> {
  const sends = (await readToolAs(agentOne, 'list_send_history', {}))['sends'] as Entry[];
  const entry = sends.find((send) => send.requestId === requestId);
  if (entry === undefined) throw new Error('the request is not in the history');
  return entry;
}

function requestIds(page: Record<string, unknown>): string[] {
  return (page['sends'] as Entry[]).map(({ requestId }) => requestId);
}

/** Every outbox document's update time and updatedAt field, by name. */
async function outboxUpdates(): Promise<Record<string, unknown>> {
  return Object.fromEntries((await outboxDocuments()).map(({ name, updateTime, fields }) => [name, [updateTime, fields?.['updatedAt']]]));
}

async function clearAll(): Promise<void> {
  await clearOutbox();
  await clearCloudCopy();
}
