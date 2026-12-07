// F017 (bridge side): review, edit and cancel pending sends. An agent lists the open send requests (scheduled, queued,
// claimed, sending, retry_wait), oldest due first, with their text (list_pending_sends); edits a request's text,
// recipient or time only while it is scheduled or queued (edit_send); and cancels one while it is scheduled, queued or
// in retry_wait, never once the Mac is sending it (cancel_send). Every other change is refused as a normal answer
// (changed:false, its reason and a message that quotes no input), and changes nothing. The Mac app's calls are made here
// as it makes them (createCaller), as are its claims of an edited or cancelled request. Each request names the app that
// created it as the send history does (requestedBy: its Connected Apps id, name and whether it is revoked; never its raw
// client_id). An agent edits and cancels only the sends its own app queued (another app's is refused as other_app, and
// listed as not changeable); the Mac app, the owner's, changes any. An agent's edit of the recipient or text names who
// asked for the new version (askedBy, checked as send_text checks it); a reschedule and the Mac app's edits need not.
// send_status names who last edited a request and when. TS001-TS010.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION, textHash } from '../src/api-contract.js';
import { localOfInstant } from '../src/local-time.js';
import { TRUST_NOTICE } from '../src/mcp.js';
import { appRouter } from '../src/router.js';
import { mac, agent as otherApp, queue as queueTo, queueRetryWait, type Schedule } from './outbox-calls.js';
import {
  ASKED_BY_OWNER,
  clearSendState,
  clientRecordId,
  collectionDocuments,
  type Connection,
  connectWith,
  deleteDocuments,
  type FirestoreFields,
  MCP_URL,
  outboxDocuments,
  ownerIdToken,
  readToolAs,
  seedCloudCopy,
  toolResultAs,
  toolText,
  writeFirestoreDocument,
} from './support.js';

const TEXT = 'Pick up the cake at 5';
const NEW_TEXT = 'Pick up the cake at 6 instead';
const PHONE = '+15551234567';
const OTHER_PHONE = '+15559876543';
const GROUP = 'iMessage;+;chat-book-club';
const CHICAGO = 'America/Chicago';
const LONDON = 'Europe/London';
const NEW_YORK = 'America/New_York';
// Januaries two and three years ahead, whatever year the suite runs in: Chicago keeps CST (UTC-6), London GMT (UTC+0).
const AHEAD_YEAR = new Date().getUTCFullYear() + 2;
const AHEAD = `${AHEAD_YEAR}-01-15`;
const LATER = `${AHEAD_YEAR + 1}-01-15`;
// How far ahead an edit moves a send it then sees claimed, and how long past that the Mac app claims it.
const SOON_MS = 2_500;
const PAST_DUE_MS = 300;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Pending = Record<string, unknown>;

// The agent's MCP client name: each test's texts are queued by its own app, which its requests name.
const AGENT_NAME = 'Kitchen Agent';
// The refusals of an edit and a cancel of another app's send.
const OTHER_APP_EDIT = 'This send can’t be edited: another app queued it. Only that app, or the owner in the Mac app, can change it.';
const OTHER_APP_CANCEL = 'This send can’t be cancelled: another app queued it. Only that app, or the owner in the Mac app, can cancel it.';
// What edit_send answers a change of recipient or text that names no one, or no trusted message, as who asked.
const EDIT_UNASKED =
  'Refused: an edit that changes `to` or `text` must name who asked for the new version in askedBy: {"kind":"owner"} once the owner has OKed the new ' +
  'recipient and exact text in this conversation, or {"kind":"trusted_message","messageGuid":...} citing a trusted person\'s stored message (not a ' +
  'one-time code). Nothing was changed.';
// The Mac app, as a request it edited names it: its client has no Connected Apps record here.
const MAC_APP = { id: clientRecordId('mac-app'), name: null, revoked: false };

type Caller = ReturnType<typeof appRouter.createCaller>;

let agent: Connection;
// The agent's own app's procedures, as its tools call them, and the app as its requests name it.
let agentCaller: Caller;
let creatorApp: { id: string; name: string; revoked: boolean };

beforeAll(async () => {
  agent = await connectWith(await ownerIdToken(), MCP_URL, AGENT_NAME);
  agentCaller = appRouter.createCaller({ uid: 'owner', clientId: agent.clientId, macApp: false });
  creatorApp = { id: clientRecordId(agent.clientId), name: AGENT_NAME, revoked: false };
});

beforeEach(clearSendState);
afterAll(clearSendState);

test('an agent lists the pending and scheduled sends, oldest due first, with their text and what may be changed @TS001 @happyPath', async () => {
  // Given one waiting to retry (created first, so only its next attempt puts it after the others), a queued send, a
  // claimed one, two scheduled (different zones, one later), and finished ones (sent, failed, unconfirmed, cancelled).
  await writeOwnerTimezone(CHICAGO);
  const waiting = await retryWait();
  const queued = await queue();
  const claimed = await inStatus('claimed');
  const later = await queue({ sendAt: `${LATER}T09:00`, timezone: LONDON });
  const sooner = await queue({ sendAt: `${AHEAD}T09:00` });
  for (const status of ['sent', 'failed', 'unconfirmed', 'cancelled']) await inStatus(status);

  // When the agent lists the pending sends.
  const listed = await readToolAs(agent, 'list_pending_sends', {});

  // Then only the five open ones are listed, oldest due first: the queued and claimed ones by when they were created,
  // the retry by its next attempt, and the scheduled ones by their sendAt.
  const sends = listed['sends'] as Pending[];
  expect(sends.map(({ requestId }) => requestId)).toEqual([queued, claimed, waiting, sooner, later]);
  expect(listed).toMatchObject({ notice: TRUST_NOTICE, hasMore: false });
  // And each carries its recipient, text, status, the app that created it, attempt count and schedule, and what may be
  // done to it; never the creator's raw client_id.
  const [queuedSend, claimedSend, waitingSend, soonerSend, laterSend] = sends;
  const common = { to: PHONE, text: TEXT, requestedBy: creatorApp, createdAt: expect.any(String), updatedAt: expect.any(String) };
  expect(JSON.stringify(sends)).not.toContain(agent.clientId);
  // The bridge speaks API 16 or later (requestedBy).
  expect(API_VERSION).toBeGreaterThanOrEqual(16);
  expect(queuedSend).toEqual({
    ...common,
    requestId: queued,
    status: 'queued',
    attempts: 0,
    reason: null,
    nextAttemptAt: null,
    sendAt: null,
    localSendAt: null,
    timezone: null,
    canEdit: true,
    canCancel: true,
  });
  expect(claimedSend).toMatchObject({ status: 'claimed', canEdit: false, canCancel: false });
  expect(waitingSend).toMatchObject({ ...common, status: 'retry_wait', attempts: 1, reason: 'no_match', nextAttemptAt: expect.any(String), canEdit: false, canCancel: true });
  expect(soonerSend).toMatchObject({ status: 'scheduled', sendAt: `${AHEAD}T15:00:00.000Z`, localSendAt: `${AHEAD}T09:00:00`, timezone: CHICAGO, canEdit: true, canCancel: true });
  expect(laterSend).toMatchObject({ status: 'scheduled', sendAt: `${LATER}T09:00:00.000Z`, localSendAt: `${LATER}T09:00:00`, timezone: LONDON });

  // When the agent asks for fewer than there are, it gets that many, oldest due first, and hasMore.
  const page = await readToolAs(agent, 'list_pending_sends', { limit: 2 });
  expect((page['sends'] as Pending[]).map(({ requestId }) => requestId)).toEqual([queued, claimed]);
  expect(page['hasMore']).toBe(true);
});

test('an agent edits a scheduled send\'s text, recipient and time, read in the request\'s own zone, and the Mac sends the edit @TS002 @happyPath', { timeout: 30_000 }, async () => {
  // Given the owner's zone is Chicago, and a send scheduled in London time.
  await writeOwnerTimezone(CHICAGO);
  const requestId = await queue({ sendAt: `${AHEAD}T09:00`, timezone: LONDON });

  // When the agent edits its text, its recipient (a phone number in another form) and its time, naming no zone.
  const edited = await readToolAs(agent, 'edit_send', { requestId, text: NEW_TEXT, to: '(555) 987-6543', sendAt: `${AHEAD}T10:30`, askedBy: ASKED_BY_OWNER });

  // Then it is changed: the recipient normalized, the text new, the time read in London (the request's zone), still
  // scheduled.
  expect(edited).toMatchObject({
    changed: true,
    send: { requestId, to: OTHER_PHONE, text: NEW_TEXT, status: 'scheduled', sendAt: `${AHEAD}T10:30:00.000Z`, localSendAt: `${AHEAD}T10:30:00`, timezone: LONDON, canEdit: true },
  });
  // And it still names the app that created it, never its raw client_id.
  expect((edited['send'] as Pending)['requestedBy']).toEqual(creatorApp);
  expect(JSON.stringify(edited)).not.toContain(agent.clientId);
  // And the stored request has the new hash, and who edited it and when.
  expect(await storedFields(requestId)).toMatchObject({
    to: { stringValue: OTHER_PHONE },
    textHash: { stringValue: await textHash(NEW_TEXT) },
    editedBy: { stringValue: agent.clientId },
    editedAt: { timestampValue: expect.any(String) },
    createdBy: { stringValue: agent.clientId },
  });
  // And send_status shows the new time, and the app that edited it and when.
  expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({
    status: 'scheduled',
    sendAt: `${AHEAD}T10:30:00.000Z`,
    localSendAt: `${AHEAD}T10:30:00`,
    editedBy: creatorApp,
    editedAt: expect.stringMatching(ISO),
  });

  // When it is edited to go a moment from now, and the Mac app claims it once due.
  const soon = localOfInstant(Date.now() + SOON_MS, LONDON);
  expect(await readToolAs(agent, 'edit_send', { requestId, sendAt: soon })).toMatchObject({ changed: true, send: { status: 'scheduled', localSendAt: soon } });
  await delay(SOON_MS + PAST_DUE_MS);

  // Then the claim answers the new text, recipient and hash.
  expect(await mac.outbox.claim({ requestId })).toMatchObject({ claimed: true, to: OTHER_PHONE, text: NEW_TEXT, textHash: await textHash(NEW_TEXT) });
});

test('editing the time moves a send between scheduled and queued; editing only the text keeps its schedule @TS003', async () => {
  await writeOwnerTimezone(CHICAGO);

  // A scheduled send edited to send now is queued and claimable at once.
  const toNow = await queue({ sendAt: `${AHEAD}T09:00` });
  expect(await agentCaller.outbox.edit({ requestId: toNow, sendAt: null })).toMatchObject({ changed: true, send: { status: 'queued', sendAt: null, timezone: null } });
  expect(await mac.outbox.claim({ requestId: toNow })).toMatchObject({ claimed: true });

  // A scheduled send edited to a past local time is queued too.
  const toPast = await queue({ sendAt: `${AHEAD}T09:00` });
  expect(await agentCaller.outbox.edit({ requestId: toPast, sendAt: '2025-01-15T09:00' })).toMatchObject({ changed: true, send: { status: 'queued', localSendAt: '2025-01-15T09:00:00' } });

  // A queued send edited to a future time is scheduled, in the zone given, else the owner's; no claim takes it.
  const toZone = await queue();
  expect(await agentCaller.outbox.edit({ requestId: toZone, sendAt: `${AHEAD}T09:00`, timezone: NEW_YORK })).toMatchObject({ changed: true, send: { status: 'scheduled', timezone: NEW_YORK } });
  const toOwner = await queue();
  expect(await agentCaller.outbox.edit({ requestId: toOwner, sendAt: `${AHEAD}T09:00` })).toMatchObject({ changed: true, send: { status: 'scheduled', timezone: CHICAGO, sendAt: `${AHEAD}T15:00:00.000Z` } });
  expect(await mac.outbox.claim({ requestId: toOwner })).toEqual({ claimed: false });

  // Editing only a scheduled send's text keeps its schedule and status.
  const textOnly = await queue({ sendAt: `${AHEAD}T09:00` });
  expect(await agentCaller.outbox.edit({ requestId: textOnly, text: NEW_TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ changed: true, send: { status: 'scheduled', text: NEW_TEXT, sendAt: `${AHEAD}T15:00:00.000Z`, timezone: CHICAGO } });

  // A sendAt with no zone anywhere (none given, none on the request, none for the owner) is the precondition tool error.
  await deleteDocuments(await collectionDocuments('system'));
  const noZone = await queue();
  const refused = await toolResultAs(agent, 'edit_send', { requestId: noZone, sendAt: `${AHEAD}T09:00` });
  expect(refused.isError).toBe(true);
  expect(toolText(refused)).toContain('timezone');
  expect(await storedFields(noZone)).toMatchObject({ status: { stringValue: 'queued' }, sendAt: { nullValue: null } });
});

test.each([
  { status: 'retry_wait', reason: 'waiting_to_retry', cause: /retry/i },
  { status: 'claimed', reason: 'already_sending', cause: /sending/i },
  { status: 'sending', reason: 'already_sending', cause: /sending/i },
  { status: 'sent', reason: 'already_sent', cause: /sent/i },
  { status: 'delivered', reason: 'already_sent', cause: /sent/i },
  { status: 'failed', reason: 'already_failed', cause: /failed/i },
  { status: 'unconfirmed', reason: 'maybe_sent', cause: /may have been sent/i },
  { status: 'cancelled', reason: 'already_cancelled', cause: /cancelled/i },
])('a $status send cannot be edited: changed:false, $reason, and nothing changes @TS004 @errorPath', async ({ status, reason, cause }) => {
  // Given a send in that status.
  const requestId = await inStatus(status);
  const before = await storedFields(requestId);

  // When the agent edits its text, recipient and time.
  const refused = await readToolAs(agent, 'edit_send', { requestId, text: NEW_TEXT, to: OTHER_PHONE, sendAt: null });

  // Then it is refused with its status, the reason and a message naming the cause, quoting no input.
  expect(refused).toMatchObject({ changed: false, requestId, status, reason, message: expect.stringMatching(cause) });
  expect(String(refused['message'])).toMatch(/edit/i);
  expect(String(refused['message'])).not.toContain(NEW_TEXT);
  // And the stored request is unchanged.
  expect(await storedFields(requestId)).toEqual(before);
});

test('bad edits change nothing: an invalid recipient, an unknown chat, an unknown request, or bad input @TS005 @errorPath', async () => {
  await writeOwnerTimezone(CHICAGO);
  await seedCloudCopy({ [GROUP]: { service: 'iMessage', isGroup: true, displayName: 'Book Club', participants: [], lastMessageAt: new Date() } }, {});
  const requestId = await queue({ sendAt: `${AHEAD}T09:00` });
  const before = await storedFields(requestId);

  // A recipient that is no handle or chat, and a chat that is not stored, are refused with their reasons.
  expect(await readToolAs(agent, 'edit_send', { requestId, to: 'not a phone' })).toMatchObject({ changed: false, status: 'scheduled', reason: 'invalid_recipient', message: expect.any(String) });
  expect(await readToolAs(agent, 'edit_send', { requestId, to: 'iMessage;+;chat-missing' })).toMatchObject({ changed: false, reason: 'chat_not_found' });
  // (A stored chat is a valid recipient.)
  expect(await agentCaller.outbox.edit({ requestId: await queue(), to: GROUP, askedBy: ASKED_BY_OWNER })).toMatchObject({ changed: true, send: { to: GROUP } });

  // An unknown request is the not-found tool error.
  const unknown = await toolResultAs(agent, 'edit_send', { requestId: randomUUID(), text: NEW_TEXT });
  expect([unknown.isError, toolText(unknown)]).toEqual([true, 'No send request with that requestId.']);

  // No fields, and a timezone without a sendAt, are invalid input; so are an empty text and a malformed sendAt.
  for (const args of [{ requestId }, { requestId, text: NEW_TEXT, timezone: LONDON }]) {
    const invalid = await toolResultAs(agent, 'edit_send', args);
    expect([invalid.isError, toolText(invalid)]).toEqual([true, 'Invalid input.']);
  }
  for (const args of [{ requestId, text: '' }, { requestId, sendAt: '2027-01-15 09:00' }]) {
    const invalid = await toolResultAs(agent, 'edit_send', args);
    expect(invalid.isError).toBe(true);
    expect(toolText(invalid)).not.toContain('2027-01-15 09:00');
  }
  await expect(agentCaller.outbox.edit({ requestId })).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  // And in each case the stored request is unchanged.
  expect(await storedFields(requestId)).toEqual(before);
});

test('an agent cancels a scheduled, a queued and a retry_wait send, and the Mac never claims them @TS006 @happyPath', async () => {
  // Given a scheduled send, a queued one and one waiting to retry.
  await writeOwnerTimezone(CHICAGO);
  const scheduled = await queue({ sendAt: `${AHEAD}T09:00` });
  const queued = await queue();
  const waiting = await retryWait();

  for (const requestId of [scheduled, queued, waiting]) {
    // When the agent cancels it, it is cancelled.
    expect(await readToolAs(agent, 'cancel_send', { requestId })).toMatchObject({ changed: true, requestId, status: 'cancelled' });
    // And the stored request says who cancelled it and when.
    expect(await storedFields(requestId)).toMatchObject({
      status: { stringValue: 'cancelled' },
      cancelledBy: { stringValue: agent.clientId },
      cancelledAt: { timestampValue: expect.any(String) },
      nextAttemptAt: { nullValue: null },
    });
    // And send_status shows it cancelled, and a later claim takes nothing.
    expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({ status: 'cancelled' });
    expect(await mac.outbox.claim({ requestId })).toEqual({ claimed: false });
  }
  // And the retry keeps its last failure's reason.
  expect(await readToolAs(agent, 'send_status', { requestId: waiting })).toMatchObject({ reason: 'no_match' });
  // And none is pending any more.
  expect((await readToolAs(agent, 'list_pending_sends', {}))['sends']).toEqual([]);
});

test.each([
  { status: 'claimed', reason: 'already_sending', cause: /mac is sending/i },
  { status: 'sending', reason: 'already_sending', cause: /mac is sending/i },
  { status: 'sent', reason: 'already_sent', cause: /sent/i },
  { status: 'delivered', reason: 'already_sent', cause: /sent/i },
  { status: 'failed', reason: 'already_failed', cause: /failed/i },
  { status: 'unconfirmed', reason: 'maybe_sent', cause: /may have been sent/i },
  { status: 'cancelled', reason: 'already_cancelled', cause: /cancelled/i },
])('a $status send cannot be cancelled: changed:false, $reason, and its status stays @TS007 @errorPath', async ({ status, reason, cause }) => {
  const requestId = await inStatus(status);

  const refused = await readToolAs(agent, 'cancel_send', { requestId });

  expect(refused).toMatchObject({ changed: false, requestId, status, reason, message: expect.stringMatching(cause) });
  expect(String(refused['message'])).toMatch(/cancel/i);
  expect(await storedFields(requestId)).toMatchObject({ status: { stringValue: status } });
});

test('whichever of a claim and a cancel commits first wins @TS007', async () => {
  // A cancel first: the Mac app's claim takes nothing, and it cannot recover it.
  const cancelledFirst = await queue();
  expect(await agentCaller.outbox.cancel({ requestId: cancelledFirst })).toMatchObject({ changed: true });
  expect(await mac.outbox.claim({ requestId: cancelledFirst })).toEqual({ claimed: false });
  expect(await mac.outbox.recover({ requestId: cancelledFirst, status: 'claimed', found: null })).toEqual({ recovered: false, reason: 'not_recoverable' });

  // A claim first: the cancel is refused, the Mac is sending it.
  const claimedFirst = await queue();
  expect(await mac.outbox.claim({ requestId: claimedFirst })).toMatchObject({ claimed: true });
  expect(await agentCaller.outbox.cancel({ requestId: claimedFirst })).toMatchObject({ changed: false, status: 'claimed', reason: 'already_sending' });
  expect(await storedFields(claimedFirst)).toMatchObject({ status: { stringValue: 'claimed' } });
});

test('the Mac app lists, edits and cancels through the same procedures, and the bridge speaks at least API 11 @TS008', async () => {
  expect(API_VERSION).toBeGreaterThanOrEqual(11);
  await writeOwnerTimezone(CHICAGO);
  const requestId = await queue({ sendAt: `${AHEAD}T09:00` });

  expect(await mac.outbox.listPending({})).toMatchObject({ sends: [{ requestId, status: 'scheduled', text: TEXT }], hasMore: false });
  expect(await mac.outbox.edit({ requestId, text: NEW_TEXT })).toMatchObject({ changed: true, send: { requestId, text: NEW_TEXT } });
  expect(await storedFields(requestId)).toMatchObject({ editedBy: { stringValue: 'mac-app' } });
  expect(await mac.outbox.status({ requestId })).toMatchObject({ editedBy: MAC_APP, editedAt: expect.stringMatching(ISO) });
  expect(await mac.outbox.cancel({ requestId })).toEqual({ changed: true, requestId, status: 'cancelled' });
  expect(await storedFields(requestId)).toMatchObject({ cancelledBy: { stringValue: 'mac-app' } });
  await expect(mac.outbox.cancel({ requestId: randomUUID() })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test("an agent can't edit or cancel another app's send; that app and the Mac app can @TS009 @errorPath", async () => {
  // Given a send another app queued.
  const theirs = await queueTo(PHONE, { text: TEXT, by: otherApp });
  const before = await storedFields(theirs);

  // When the agent lists the pending sends, it is shown as one the agent may not change.
  const listed = (await readToolAs(agent, 'list_pending_sends', {}))['sends'] as Pending[];
  expect(listed).toMatchObject([{ requestId: theirs, status: 'queued', canEdit: false, canCancel: false }]);

  // When the agent edits or cancels it, each is refused (another app queued it), and nothing changes.
  const refusal = { notice: TRUST_NOTICE, changed: false, requestId: theirs, status: 'queued', reason: 'other_app' };
  expect(await readToolAs(agent, 'edit_send', { requestId: theirs, text: NEW_TEXT })).toEqual({ ...refusal, message: OTHER_APP_EDIT });
  expect(await readToolAs(agent, 'cancel_send', { requestId: theirs })).toEqual({ ...refusal, message: OTHER_APP_CANCEL });
  expect(await storedFields(theirs)).toEqual(before);

  // And the Mac app lists it as changeable; the app that queued it edits it, and the Mac app cancels it.
  expect(await mac.outbox.listPending({})).toMatchObject({ sends: [{ requestId: theirs, canEdit: true, canCancel: true }] });
  expect(await otherApp.outbox.edit({ requestId: theirs, text: NEW_TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ changed: true, send: { text: NEW_TEXT, canEdit: true, canCancel: true } });
  expect(await mac.outbox.cancel({ requestId: theirs })).toMatchObject({ changed: true, status: 'cancelled' });

  // And the app check comes before the status: the agent's cancel of it, now cancelled, is still refused as another app's.
  expect(await agentCaller.outbox.cancel({ requestId: theirs })).toMatchObject({ changed: false, status: 'cancelled', reason: 'other_app' });

  // And the app that queued a send cancels it itself.
  const second = await queueTo(PHONE, { text: TEXT, by: otherApp });
  expect(await otherApp.outbox.cancel({ requestId: second })).toMatchObject({ changed: true, status: 'cancelled' });
});

test("an agent's edit of the recipient or text names who asked for it; a reschedule and the Mac app's edits need not @TS010 @errorPath", async () => {
  // Given a scheduled send the agent's app queued, never edited: send_status names no editor. (API 19 or later.)
  expect(API_VERSION).toBeGreaterThanOrEqual(19);
  await writeOwnerTimezone(CHICAGO);
  const requestId = await queue({ sendAt: `${AHEAD}T09:00` });
  const before = await storedFields(requestId);
  const status = await readToolAs(agent, 'send_status', { requestId });
  expect(status).not.toHaveProperty('editedBy');
  expect(status).not.toHaveProperty('editedAt');

  // When the agent changes its text, or its recipient, naming no one who asked, each is the refusal tool error.
  for (const change of [{ text: NEW_TEXT }, { to: OTHER_PHONE }, { text: NEW_TEXT, sendAt: null }]) {
    const refused = await toolResultAs(agent, 'edit_send', { requestId, ...change });
    expect([refused.isError, toolText(refused)]).toEqual([true, EDIT_UNASKED]);
  }
  // And through the router it is forbidden; nothing is stored.
  await expect(agentCaller.outbox.edit({ requestId, to: OTHER_PHONE })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await storedFields(requestId)).toEqual(before);

  // When it changes only the time, it needs no askedBy.
  expect(await readToolAs(agent, 'edit_send', { requestId, sendAt: `${LATER}T09:00` })).toMatchObject({ changed: true, send: { localSendAt: `${LATER}T09:00:00` } });
  // When it changes the text naming the owner as who asked, it is changed.
  expect(await readToolAs(agent, 'edit_send', { requestId, text: NEW_TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ changed: true, send: { text: NEW_TEXT } });

  // And the Mac app (the owner, in its panel) changes the recipient and text with no askedBy; the stored one stays.
  expect(await mac.outbox.edit({ requestId, to: OTHER_PHONE, text: TEXT })).toMatchObject({ changed: true, send: { to: OTHER_PHONE, text: TEXT } });
  expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({ askedBy: ASKED_BY_OWNER, editedBy: MAC_APP, editedAt: expect.stringMatching(ISO) });
});

/** The agent's app queues TEXT to PHONE (scheduled with a sendAt): its requestId. */
function queue(schedule?: Schedule): Promise<string> {
  return queueTo(PHONE, { text: TEXT, by: agentCaller, ...schedule });
}

/** TEXT queued to PHONE by the agent's app, its first attempt failed (no_match), so it waits to retry: its requestId. */
function retryWait(): Promise<string> {
  return queueRetryWait(PHONE, { text: TEXT, by: agentCaller });
}

/** A queued text moved to this status (retry_wait through a failed attempt; any other written as the bridge would): its requestId. */
async function inStatus(status: string): Promise<string> {
  if (status === 'retry_wait') return retryWait();
  const requestId = await queue();
  await writeFirestoreDocument(`outbox/${requestId}`, { status: { stringValue: status } });
  return requestId;
}

/** Makes system/settings' data the owner's zone only, as a Mac app that linked would have left it. */
function writeOwnerTimezone(timezone: string): Promise<void> {
  return writeFirestoreDocument('system/settings', { data: { mapValue: { fields: { ownerTimezone: { stringValue: timezone } } } } });
}

/** The request's stored fields (Firestore REST values). */
async function storedFields(requestId: string): Promise<FirestoreFields | undefined> {
  return (await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${requestId}`))?.fields;
}
