// F016 (bridge side): scheduled sends. send_text (outbox.create) takes an optional sendAt, a local date-time with no
// offset, read in the caller's `timezone` or else the owner's (system/settings data.ownerTimezone, which the Mac app keeps
// in step through settings.setOwnerTimezone). A sendAt still ahead stores the request scheduled; one now or past queues it
// to send now; either way its sendAt (UTC) and zone are stored and shown back, with the local time they make. A claim
// takes a scheduled request only once its sendAt has come by the bridge's clock, and from then on it is a send-now
// request. No text is ever sent: the Mac app's calls are made here as it makes them (createCaller). TS001-TS009.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { instantOfLocal, localOfInstant } from '../src/local-time.js';
import { appRouter } from '../src/router.js';
import {
  ASKED_BY_OWNER,
  clearOutbox,
  collectionDocuments,
  connectAsOwner,
  type Connection,
  deleteDocuments,
  type FirestoreFields,
  outboxDocuments,
  readToolAs,
  toolResultAs,
  toolText,
  writeFirestoreDocument,
  writeSendSettings,
} from './support.js';

const TEXT = 'Happy birthday!';
const PHONE = '+15551234567';
const CHICAGO = 'America/Chicago';
const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';
// A January two years ahead, whatever year the suite runs in: Chicago keeps CST (UTC-6) and London GMT (UTC+0) then.
const AHEAD_YEAR = new Date().getUTCFullYear() + 2;
const AHEAD = `${AHEAD_YEAR}-01-15`;
// How long past a request's sendAt the Mac app claims it.
const PAST_DUE_MS = 200;
const SENT_GUID = 'scheduled-message-1';

const mac = appRouter.createCaller({ uid: 'owner', clientId: 'mac-app', macApp: true });
const agentCaller = appRouter.createCaller({ uid: 'owner', clientId: 'connector', macApp: false });

let agent: Connection;

beforeAll(async () => {
  agent = await connectAsOwner();
});

beforeEach(clearAll);
afterAll(clearAll);

test('an agent schedules a text in the owner\'s zone with send_text, and send_status shows when it goes @TS001 @happyPath', async () => {
  // Given the owner's zone is America/Chicago.
  await writeOwnerTimezone(CHICAGO);

  // When an agent schedules a text for 09:00 on a future date, naming no zone.
  const sent = await readToolAs(agent, 'send_text', { to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER });

  // Then it is scheduled for 09:00 Chicago time (15:00 UTC in January), and the zone is shown back.
  const schedule = { sendAt: `${AHEAD}T15:00:00.000Z`, localSendAt: `${AHEAD}T09:00:00`, timezone: CHICAGO };
  expect(sent).toMatchObject({ status: 'scheduled', ...schedule });

  // And send_status shows the same.
  expect(await readToolAs(agent, 'send_status', { requestId: sent['requestId'] })).toMatchObject({ status: 'scheduled', ...schedule });

  // And the outbox stores the sendAt as a UTC timestamp and the zone.
  expect((await storedFields(sent['requestId'] as string))).toMatchObject({
    status: { stringValue: 'scheduled' },
    sendAt: { timestampValue: `${AHEAD}T15:00:00Z` },
    timezone: { stringValue: CHICAGO },
  });
});

test('a caller who names another zone has sendAt read in it, and that zone shown back @TS002', async () => {
  await writeOwnerTimezone(CHICAGO);

  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, timezone: 'europe/london', askedBy: ASKED_BY_OWNER });

  expect(created).toMatchObject({ status: 'scheduled', sendAt: `${AHEAD}T09:00:00.000Z`, localSendAt: `${AHEAD}T09:00:00`, timezone: LONDON });
});

test.each([
  { when: 'a time in the spring-forward gap moves forward by the gap', local: '2027-03-14T02:30', zone: NEW_YORK, utc: '2027-03-14T07:30:00Z', shown: '2027-03-14T03:30:00' },
  { when: 'a time in the fall-back overlap takes the earlier instant', local: '2027-11-07T01:30', zone: NEW_YORK, utc: '2027-11-07T05:30:00Z', shown: '2027-11-07T01:30:00' },
  { when: 'a normal time round-trips', local: '2027-06-01T12:34:56', zone: NEW_YORK, utc: '2027-06-01T16:34:56Z', shown: '2027-06-01T12:34:56' },
  { when: 'a half-hour zone converts', local: '2027-01-15T09:00', zone: 'Asia/Kolkata', utc: '2027-01-15T03:30:00Z', shown: '2027-01-15T09:00:00' },
  { when: 'a southern-hemisphere summer time converts', local: '2027-01-15T09:00', zone: 'Australia/Sydney', utc: '2027-01-14T22:00:00Z', shown: '2027-01-15T09:00:00' },
  { when: 'a southern-hemisphere winter time converts', local: '2027-07-15T09:00', zone: 'Australia/Sydney', utc: '2027-07-14T23:00:00Z', shown: '2027-07-15T09:00:00' },
])('$when @TS003', ({ local, zone, utc, shown }) => {
  const instant = instantOfLocal(local, zone);
  expect(new Date(instant).toISOString()).toBe(new Date(utc).toISOString());
  expect(localOfInstant(instant, zone)).toBe(shown);
});

test('a scheduled time in a DST gap is stored at the instant it moves to, and shown at its real local time @TS003', async () => {
  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: '2027-03-14T02:30', timezone: NEW_YORK, askedBy: ASKED_BY_OWNER });

  expect(created).toMatchObject({ sendAt: '2027-03-14T07:30:00.000Z', localSendAt: '2027-03-14T03:30:00', timezone: NEW_YORK });
});

test('with no owner zone and no timezone, a schedule is refused as a precondition, telling the agent to pass timezone, and nothing is stored @TS004 @errorPath', async () => {
  // Given no zone is known for the owner (the Mac app has not set one).
  await writeSendSettings({ maxAttempts: 4 });

  // When a client schedules a text naming no zone, it is refused.
  await expect(agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  // And an agent's send_text fails with a message naming timezone.
  const refused = await toolResultAs(agent, 'send_text', { to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER });
  expect(refused.isError).toBe(true);
  expect(toolText(refused)).toContain('timezone');

  // And nothing is stored.
  expect(await outboxDocuments()).toEqual([]);
});

test.each([
  { input: 'a sendAt in UTC (Z)', schedule: { sendAt: `${AHEAD}T09:00Z` } },
  { input: 'a sendAt with an offset', schedule: { sendAt: `${AHEAD}T09:00+01:00` } },
  { input: 'an impossible date', schedule: { sendAt: '2027-02-30T09:00' } },
  { input: 'an impossible time', schedule: { sendAt: '2027-02-10T24:00' } },
  { input: 'a malformed sendAt', schedule: { sendAt: '2027-02-10 09:00' } },
  { input: 'a date with no time', schedule: { sendAt: '2027-02-10' } },
  { input: 'an unknown zone', schedule: { sendAt: `${AHEAD}T09:00`, timezone: 'Mars/Olympus_Mons' } },
  { input: 'a timezone without sendAt', schedule: { timezone: CHICAGO } },
])('$input is refused as a bad request, and nothing is stored @TS004 @errorPath', async ({ schedule }) => {
  await writeOwnerTimezone(CHICAGO);

  await expect(agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, ...schedule, askedBy: ASKED_BY_OWNER })).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(await outboxDocuments()).toEqual([]);
});

test('a sendAt in the past is queued to send now, with its sendAt and zone stored and shown @TS005', async () => {
  await writeOwnerTimezone(CHICAGO);

  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: '2026-01-15T09:00', askedBy: ASKED_BY_OWNER });

  const schedule = { sendAt: '2026-01-15T15:00:00.000Z', localSendAt: '2026-01-15T09:00:00', timezone: CHICAGO };
  expect(created).toMatchObject({ status: 'queued', ...schedule });
  expect(await agentCaller.outbox.status({ requestId: created.requestId })).toMatchObject({ status: 'queued', ...schedule });
  expect(await mac.outbox.claim({ requestId: created.requestId })).toMatchObject({ claimed: true, attempt: 1 });
});

test('a send-now request shows no schedule @TS005', async () => {
  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER });

  expect(created).toEqual({ requestId: created.requestId, status: 'queued' });
  expect(await agentCaller.outbox.status({ requestId: created.requestId })).toMatchObject({ status: 'queued', sendAt: null, localSendAt: null, timezone: null });
});

test.each([5, 20])('a sendAt %i years out is scheduled, and no claim takes it @TS006', async (years) => {
  await writeOwnerTimezone(CHICAGO);
  const year = new Date().getUTCFullYear() + years;

  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: `${year}-06-01T09:00`, askedBy: ASKED_BY_OWNER });

  expect(created).toMatchObject({ status: 'scheduled', localSendAt: `${year}-06-01T09:00:00`, timezone: CHICAGO });
  expect(await mac.outbox.claim({ requestId: created.requestId })).toEqual({ claimed: false });
  expect(await agentCaller.outbox.status({ requestId: created.requestId })).toMatchObject({ status: 'scheduled' });
});

test('a scheduled request is not claimed before its sendAt, then is claimed and sent as a send-now request @TS007', { timeout: 30_000 }, async () => {
  // Given a text scheduled a few seconds ahead, in Chicago time.
  await writeOwnerTimezone(CHICAGO);
  const sendAt = localOfInstant(Date.now() + 3_000, CHICAGO);
  const { requestId } = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt, askedBy: ASKED_BY_OWNER });

  // When the Mac app claims it before then, it gets nothing, and the request stays scheduled.
  expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false });
  const scheduled = await agentCaller.outbox.status({ requestId });
  expect(scheduled).toMatchObject({ status: 'scheduled', localSendAt: sendAt });

  // When its sendAt has come, the Mac app claims it as the first attempt, through iMessage.
  await delay(Date.parse(scheduled.sendAt ?? '') - Date.now() + PAST_DUE_MS);
  const claimed = await mac.outbox.claim({ requestId });
  expect(claimed).toEqual({ claimed: true, to: PHONE, text: TEXT, textHash: expect.any(String), attempt: 1, service: 'iMessage', lastMethod: null });

  // And it is marked sending and recorded sent as a send-now request is.
  expect(await mac.outbox.markSending({ requestId, method: 'chat', startedAt: Date.now() })).toEqual({ status: 'sending' });
  const attempt = { service: 'iMessage', method: 'chat', at: Date.now(), result: 'sent' } as const;
  expect(await mac.outbox.recordAttempt({ requestId, attempt, outcome: 'sent', sentMessageGuid: SENT_GUID })).toEqual({ status: 'sent' });
  expect(await agentCaller.outbox.status({ requestId })).toMatchObject({ status: 'sent', sentMessageGuid: SENT_GUID, sendAt: scheduled.sendAt, timezone: CHICAGO });
});

test('the same requestId with the same recipient, text and sendAt answers the stored request; another sendAt conflicts @TS008', async () => {
  await writeOwnerTimezone(CHICAGO);
  const requestId = randomUUID();
  const first = await agentCaller.outbox.create({ requestId, to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER });

  // The same schedule (written as the same instant in the same zone named explicitly) answers the stored request.
  const replayed = await agentCaller.outbox.create({ requestId, to: '(555) 123-4567', text: TEXT, sendAt: `${AHEAD}T09:00:00`, timezone: CHICAGO, askedBy: ASKED_BY_OWNER });
  expect(replayed).toEqual({ ...first, alreadyExisted: true });

  // Another time, or none, conflicts.
  await expect(agentCaller.outbox.create({ requestId, to: PHONE, text: TEXT, sendAt: `${AHEAD}T10:00`, askedBy: ASKED_BY_OWNER })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(agentCaller.outbox.create({ requestId, to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER })).rejects.toMatchObject({ code: 'CONFLICT' });

  // And a send-now request replayed with a sendAt conflicts.
  const sendNow = randomUUID();
  await agentCaller.outbox.create({ requestId: sendNow, to: PHONE, text: TEXT, askedBy: ASKED_BY_OWNER });
  await expect(agentCaller.outbox.create({ requestId: sendNow, to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER })).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('the bridge speaks API 10 or later; the Mac app sets the owner\'s zone, keeping the other settings, and later schedules use it; only the Mac app may @TS009', async () => {
  expect(API_VERSION).toBeGreaterThanOrEqual(10);

  // Given the bridge's settings hold send limits and a sync epoch.
  await writeSendSettings({ maxAttempts: 4, syncEpoch: 3 });

  // When the Mac app sets the owner's zone (named in any case), the bridge keeps its canonical name.
  expect(await mac.settings.setOwnerTimezone({ timezone: 'europe/london' })).toEqual({ timezone: LONDON });

  // Then the settings hold it, and their other fields are kept.
  const settings = await settingsFields();
  expect(settings?.['data']).toEqual({
    mapValue: { fields: { ownerTimezone: { stringValue: LONDON }, maxAttempts: { integerValue: '4' }, syncEpoch: { integerValue: '3' } } },
  });
  expect(settings?.['updatedAt']).toMatchObject({ timestampValue: expect.any(String) });

  // And a schedule naming no zone is read in it.
  const created = await agentCaller.outbox.create({ requestId: randomUUID(), to: PHONE, text: TEXT, sendAt: `${AHEAD}T09:00`, askedBy: ASKED_BY_OWNER });
  expect(created).toMatchObject({ sendAt: `${AHEAD}T09:00:00.000Z`, timezone: LONDON });

  // And a later change moves it.
  expect(await mac.settings.setOwnerTimezone({ timezone: CHICAGO })).toEqual({ timezone: CHICAGO });
  expect((await settingsFields())?.['data']).toMatchObject({ mapValue: { fields: { ownerTimezone: { stringValue: CHICAGO } } } });

  // And any other client is refused, as is a zone that does not exist.
  await expect(agentCaller.settings.setOwnerTimezone({ timezone: LONDON })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(mac.settings.setOwnerTimezone({ timezone: 'Mars/Olympus_Mons' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect((await settingsFields())?.['data']).toMatchObject({ mapValue: { fields: { ownerTimezone: { stringValue: CHICAGO } } } });
});

/** Makes system/settings' data the owner's zone only, as a Mac app that linked would have left it. */
function writeOwnerTimezone(timezone: string): Promise<void> {
  return writeFirestoreDocument('system/settings', { data: { mapValue: { fields: { ownerTimezone: { stringValue: timezone } } } } });
}

/** system/settings' stored fields (Firestore REST values), or undefined when it is not stored. */
async function settingsFields(): Promise<FirestoreFields | undefined> {
  return (await collectionDocuments('system')).find(({ name }) => name.endsWith('/system/settings'))?.fields;
}

/** The request's stored fields (Firestore REST values). */
async function storedFields(requestId: string): Promise<FirestoreFields | undefined> {
  return (await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${requestId}`))?.fields;
}

async function clearAll(): Promise<void> {
  await clearOutbox();
  await deleteDocuments(await collectionDocuments('system'));
}
