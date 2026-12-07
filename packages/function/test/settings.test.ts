// F025 (bridge side): the owner's settings. The Mac app reads them (settings.get: the stored values, the defaults for the
// rest) and changes them (settings.update), only it: an agent is FORBIDDEN, and no MCP tool reads or changes them. Every
// value is checked and a refused one is a normal answer naming each bad field with a message that quotes nothing, and
// nothing is stored. A request copies the retry limit and SMS switch at creation; the backoff applies from each request's
// next failed attempt; the default phone region from the next request (and the person lookups). The Mac app's calls
// are made here as it makes them (createCaller); no text is ever sent. TS001-TS007.
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import { agent, claimWhenDue, failAttempt, mac, outboxFields, queue, recordFailure, servicesClaimed } from './outbox-calls.js';
import {
  ASKED_BY_OWNER,
  clearSendState,
  collectionDocuments,
  connectAsOwner,
  connectMcp,
  type Connection,
  freshAccessToken,
  readToolAs,
  seedCloudCopy,
  writeFirestoreDocument,
  writeSendSettings,
} from './support.js';

const DEFAULTS = { maxAttempts: 15, imessageAttemptsBeforeSms: 5, backoffBaseSeconds: 30, backoffMaxSeconds: 3_600, defaultPhoneRegion: 'US', keepAwakeWhileSending: false };
const CHANGED = { maxAttempts: 8, imessageAttemptsBeforeSms: 3, backoffBaseSeconds: 10, backoffMaxSeconds: 600, defaultPhoneRegion: 'GB', keepAwakeWhileSending: true };
const PHONE = '+15551234567';
const UK_MOBILE = '07700 900123';
const UK_HANDLE = '+447700900123';
const LONDON = 'Europe/London';
const TEXT = 'See you at the station';
// How long past its 1 s claim lease a sending request is recovered.
const PAST_LEASE_MS = 1_300;

let owner: Connection;

beforeAll(async () => {
  owner = await connectAsOwner();
});
beforeEach(clearSendState);
afterAll(clearSendState);

test('the owner reads the settings: the defaults when none are stored, else the stored ones and the defaults for the rest @TS001 @happyPath', async () => {
  // Given the bridge speaks at least API 13, and no settings are stored, the owner reads the defaults.
  expect(API_VERSION).toBeGreaterThanOrEqual(13);
  expect(await mac.settings.get()).toEqual(DEFAULTS);

  // When some are stored, beside the owner's zone and the sync epoch.
  await storeSettings({ maxAttempts: { integerValue: '9' }, defaultPhoneRegion: { stringValue: 'DE' } });

  // Then the owner reads those, and the defaults for the rest.
  expect(await mac.settings.get()).toEqual({ ...DEFAULTS, maxAttempts: 9, defaultPhoneRegion: 'DE' });
});

test('the owner changes every setting, keeping the bridge\'s other settings, and a partial change changes only its fields @TS002 @happyPath', async () => {
  // Given the owner's zone and a sync epoch are stored.
  await storeSettings({});

  // When the owner changes all six settings.
  expect(await mac.settings.update(CHANGED)).toEqual({ changed: true, settings: CHANGED });

  // Then the bridge holds them, and keeps the owner's zone and the sync epoch.
  expect(await storedData()).toEqual({
    ownerTimezone: { stringValue: LONDON },
    syncEpoch: { integerValue: '3' },
    maxAttempts: { integerValue: '8' },
    imessageAttemptsBeforeSms: { integerValue: '3' },
    backoffBaseSeconds: { integerValue: '10' },
    backoffMaxSeconds: { integerValue: '600' },
    defaultPhoneRegion: { stringValue: 'GB' },
    keepAwakeWhileSending: { booleanValue: true },
  });
  expect(await mac.settings.get()).toEqual(CHANGED);

  // And a partial change changes only its fields.
  expect(await mac.settings.update({ keepAwakeWhileSending: false, backoffMaxSeconds: 900 })).toEqual({ changed: true, settings: { ...CHANGED, keepAwakeWhileSending: false, backoffMaxSeconds: 900 } });
  expect(await mac.settings.get()).toEqual({ ...CHANGED, keepAwakeWhileSending: false, backoffMaxSeconds: 900 });
});

test.each([
  { patch: { maxAttempts: 0 }, fields: ['maxAttempts'], message: /retry limit/i },
  { patch: { maxAttempts: 51 }, fields: ['maxAttempts'], message: /retry limit/i },
  { patch: { maxAttempts: 2.5 }, fields: ['maxAttempts'], message: /whole number/i },
  { patch: { imessageAttemptsBeforeSms: 0 }, fields: ['imessageAttemptsBeforeSms'], message: /switch to sms/i },
  { patch: { imessageAttemptsBeforeSms: 16 }, fields: ['imessageAttemptsBeforeSms'], message: /retry limit/i },
  { patch: { maxAttempts: 3 }, fields: ['imessageAttemptsBeforeSms'], message: /switch to sms/i },
  { patch: { maxAttempts: 4, imessageAttemptsBeforeSms: 6 }, fields: ['imessageAttemptsBeforeSms'], message: /switch to sms/i },
  { patch: { backoffBaseSeconds: 0 }, fields: ['backoffBaseSeconds'], message: /first retry wait/i },
  { patch: { backoffBaseSeconds: 3_601 }, fields: ['backoffBaseSeconds'], message: /3600/ },
  { patch: { backoffMaxSeconds: 20 }, fields: ['backoffMaxSeconds'], message: /longest retry wait/i },
  { patch: { backoffMaxSeconds: 86_401 }, fields: ['backoffMaxSeconds'], message: /86400/ },
  { patch: { defaultPhoneRegion: 'XX' }, fields: ['defaultPhoneRegion'], message: /phone region/i },
  { patch: { maxAttempts: 0, backoffBaseSeconds: 0, defaultPhoneRegion: 'XX' }, fields: ['maxAttempts', 'backoffBaseSeconds', 'defaultPhoneRegion'], message: /retry limit/i },
])('an update of $patch is refused naming $fields, and nothing is stored @TS003 @errorPath', async ({ patch, fields, message }) => {
  // Given stored settings.
  await storeSettings({});
  const before = await storedData();

  // When the owner changes them to a value the rules refuse.
  const answer = await mac.settings.update(patch);

  // Then the answer names each bad field, with a message naming the setting that quotes nothing of the input.
  expect(answer).toEqual({ changed: false, problems: fields.map((field) => ({ field, message: expect.any(String) })) });
  if (answer.changed) throw new Error('the update was not refused');
  expect(answer.problems[0]?.message).toMatch(message);
  for (const { message: line } of answer.problems) expect(line).not.toContain('XX');
  // And nothing is stored.
  expect(await storedData()).toEqual(before);
});

test.each([
  { problem: 'a number as a string', patch: { maxAttempts: '6' } },
  { problem: 'a region that is not a string', patch: { defaultPhoneRegion: 44 } },
  { problem: 'keep-awake that is not a boolean', patch: { keepAwakeWhileSending: 'yes' } },
  { problem: 'an unknown setting', patch: { sendsPaused: true } },
  { problem: 'no setting at all', patch: {} },
])('an update with $problem is a BAD_REQUEST, and nothing is stored @TS003 @errorPath', async ({ patch }) => {
  await storeSettings({});
  const before = await storedData();
  await expect(mac.settings.update(patch as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await storedData()).toEqual(before);
});

test('settings are the owner\'s only: an agent can neither read nor change them, and no MCP tool does @TS004 @errorPath', async () => {
  // Given stored settings.
  await storeSettings({});
  const before = await storedData();

  // When an agent reads or changes them, it is refused.
  await expect(agent.settings.get()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(agent.settings.update({ maxAttempts: 3 })).rejects.toMatchObject({ code: 'FORBIDDEN' });

  // And no MCP tool names the settings.
  const client = await connectMcp(await freshAccessToken(owner));
  const { tools } = await client.listTools().finally(() => client.close());
  expect(tools.length).toBeGreaterThan(0);
  expect(tools.filter(({ name }) => /setting|region|retr|backoff|awake/i.test(name)).map(({ name }) => name)).toEqual([]);

  // And nothing stored changed.
  expect(await storedData()).toEqual(before);
});

test('a request keeps the retry limit and SMS switch it was created with when the owner changes them @TS005 @happyPath', { timeout: 30_000 }, async () => {
  // Given the owner's settings: 4 attempts, SMS after 2, and short waits; and a text queued to a phone number (A).
  await mac.settings.update({ maxAttempts: 4, imessageAttemptsBeforeSms: 2, backoffBaseSeconds: 1, backoffMaxSeconds: 2 });
  const first = await queue(PHONE);

  // When the owner changes them to 2 attempts, SMS after 1, and another text is queued (B).
  await mac.settings.update({ maxAttempts: 2, imessageAttemptsBeforeSms: 1 });
  const second = await queue(PHONE);

  // Then each request holds the limits it was created with.
  expect(await outboxFields(first)).toMatchObject({ maxAttempts: 4, imessageAttemptsBeforeSms: 2 });
  expect(await outboxFields(second)).toMatchObject({ maxAttempts: 2, imessageAttemptsBeforeSms: 1 });

  // And A's third claim answers SMS, and it fails exhausted only after its fourth failed attempt.
  expect(await servicesClaimed(first, 3)).toEqual(['iMessage', 'iMessage', 'SMS']);
  expect(await agent.outbox.status({ requestId: first })).toMatchObject({ status: 'retry_wait' });
  expect(await claimWhenDue(first)).toMatchObject({ claimed: true, attempt: 4, service: 'SMS' });
  await mac.outbox.markSending({ requestId: first });
  expect(await recordFailure(first, { service: 'SMS' })).toBe('failed');

  // And B's second claim answers SMS, and it fails exhausted after its second.
  expect(await servicesClaimed(second, 2)).toEqual(['iMessage', 'SMS']);
  expect(await agent.outbox.status({ requestId: second })).toMatchObject({ status: 'failed', reason: 'attempts_exhausted' });
});

test('a change of the retry waits applies from each request\'s next failed attempt, and to a recovered one @TS006 @happyPath', { timeout: 30_000 }, async () => {
  // Given a 1 s claim lease, the owner's waits of 1 s doubling to 2 s, and a text whose first attempt failed.
  await writeSendSettings({ claimLeaseSeconds: 1 });
  await mac.settings.update({ backoffBaseSeconds: 1, backoffMaxSeconds: 2 });
  const requestId = await queue(PHONE);
  expect(await waitAfter(requestId, () => failAttempt(requestId))).toBe(1_000);

  // When the owner changes the waits to 100 s doubling to 1,000 s.
  await mac.settings.update({ backoffBaseSeconds: 100, backoffMaxSeconds: 1_000 });

  // Then its next failed attempt (its second) waits 200 s, not 2 s.
  expect(await claimWhenDue(requestId)).toMatchObject({ claimed: true, attempt: 2 });
  await mac.outbox.markSending({ requestId });
  expect(await waitAfter(requestId, () => recordFailure(requestId, {}))).toBe(200_000);

  // And a request created after the change starts from 100 s.
  const later = await queue(PHONE);
  expect(await waitAfter(later, () => failAttempt(later))).toBe(100_000);

  // And a sending request recovered with an errored row found waits the current 100 s too.
  const recovered = await queue(PHONE);
  await mac.outbox.claim({ requestId: recovered });
  await mac.outbox.markSending({ requestId: recovered });
  await delay(PAST_LEASE_MS);
  const errored = { sentMessageGuid: 'recovered-errored-row', service: 'iMessage', at: Date.now(), error: true } as const;
  expect(await waitAfter(recovered, () => mac.outbox.recover({ requestId: recovered, status: 'sending', found: errored }))).toBe(100_000);
});

/** How long the request waits to retry after this failure, to the second (its nextAttemptAt within the call's own time). */
async function waitAfter(requestId: string, fail: () => Promise<unknown>): Promise<number> {
  const before = Date.now();
  await fail();
  const after = Date.now();
  const { status, nextAttemptAt } = await agent.outbox.status({ requestId });
  expect(status).toBe('retry_wait');
  const due = Date.parse(nextAttemptAt ?? '');
  return Math.round((due - (before + after) / 2) / 1_000) * 1_000;
}

test('the default phone region applies to the next request, to edits and to the person lookups; an earlier request keeps its recipient @TS007 @happyPath', async () => {
  // Given the default region (US), a UK mobile typed without its country code is not a recipient.
  const refused = await readToolAs(owner, 'send_text', { to: UK_MOBILE, text: TEXT, askedBy: ASKED_BY_OWNER });
  expect(refused).toMatchObject({ status: 'failed' });
  expect(await readToolAs(owner, 'send_status', { requestId: refused['requestId'] })).toMatchObject({ status: 'failed', reason: 'invalid_recipient' });
  // And a US number queues as before.
  const earlier = await readToolAs(owner, 'send_text', { to: '(555) 123-4567', text: TEXT, askedBy: ASKED_BY_OWNER });

  // When the owner makes the United Kingdom the default region.
  await mac.settings.update({ defaultPhoneRegion: 'GB' });

  // Then the UK mobile queues to its E.164 number, and a number with its country code stays as it is.
  const sent = await readToolAs(owner, 'send_text', { to: UK_MOBILE, text: TEXT, askedBy: ASKED_BY_OWNER });
  expect(await readToolAs(owner, 'send_status', { requestId: sent['requestId'] })).toMatchObject({ to: UK_HANDLE, status: 'queued' });
  const american = await readToolAs(owner, 'send_text', { to: '+1 415 555 0100', text: TEXT, askedBy: ASKED_BY_OWNER });
  expect(await readToolAs(owner, 'send_status', { requestId: american['requestId'] })).toMatchObject({ to: '+14155550100' });

  // And an edit to another UK mobile is read in the region too.
  expect(await readToolAs(owner, 'edit_send', { requestId: sent['requestId'], to: '07700 900456', askedBy: ASKED_BY_OWNER })).toMatchObject({ changed: true, send: { to: '+447700900456' } });

  // And list_chats with the UK mobile finds the chat it is in.
  await seedCloudCopy({ 'iMessage;-;+447700900123': { service: 'iMessage', isGroup: false, displayName: null, participants: [{ handle: UK_HANDLE, name: null }], lastMessageAt: new Date() } }, {});
  const chats = await readToolAs(owner, 'list_chats', { person: UK_MOBILE });
  expect((chats['chats'] as { chatGuid: string }[]).map(({ chatGuid }) => chatGuid)).toEqual(['iMessage;-;+447700900123']);

  // And the request made before the change keeps its stored recipient.
  expect(await readToolAs(owner, 'send_status', { requestId: earlier['requestId'] })).toMatchObject({ to: PHONE });
});

/** Stores system/settings' data: the owner's zone, a sync epoch, and these settings (Firestore REST values). */
function storeSettings(settings: Record<string, unknown>): Promise<void> {
  const data = { ownerTimezone: { stringValue: LONDON }, syncEpoch: { integerValue: '3' }, ...settings };
  return writeFirestoreDocument('system/settings', { data: { mapValue: { fields: data } } });
}

/** system/settings' stored data (Firestore REST values), or undefined. */
async function storedData(): Promise<unknown> {
  const fields = (await collectionDocuments('system')).find(({ name }) => name.endsWith('/system/settings'))?.fields;
  return (fields?.['data'] as { mapValue?: { fields?: unknown } } | undefined)?.mapValue?.fields;
}
