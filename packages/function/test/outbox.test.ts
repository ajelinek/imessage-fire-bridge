// F012 (bridge side): an agent queues a text with send_text and checks it with send_status; the Mac app claims it, marks
// it sending and records its attempt through /trpc; a later sync marks it delivered or failed. No text is ever sent:
// the Mac app's calls are made here as it makes them. TS001: a handle's request is queued at once, normalized, with the
// default limits. TS002: emails and existing chats are queued; unknown chats and bad handles fail with a reason.
// TS003: the same requestId is idempotent; with other content it conflicts. TS004: the Mac app's legal transitions, and
// CONFLICT for the rest. TS005: delivery and send errors from synced messages. TS006: only the Mac app claims, sends and
// syncs. TS007: no text in a status, an error or a log line; the outbox needs the current API version (API 6 or later).
// Since F013 a failed attempt waits to retry (retries.test.ts), so TS004's failed attempt leaves the request in
// retry_wait. Every send names who asked (askedBy, the owner here; trusted-people.test.ts cites a trusted message): its
// status and the history show it, and a send naming none is invalid input.
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { API_VERSION, INCOMPATIBLE_API_VERSION_ERROR, INCOMPATIBLE_API_VERSION_STATUS, textHash } from '../src/api-contract.js';
import { appRouter } from '../src/router.js';
import {
  ASKED_BY_OWNER,
  clearSendState,
  connectAsOwner,
  connectMcp,
  type Connection,
  connectWith,
  freshAccessToken,
  outboxDocuments,
  ownerIdToken,
  type PlainFields,
  PUBLIC_BASE_URL,
  readToolAs,
  requestTrpc,
  seedCloudCopy,
  toolResultAs,
  toolText,
  writeFirestoreDocument,
} from './support.js';

const TEXT = 'Running 10 min late, save me a seat';
const GROUP = 'iMessage;+;chat-soccer';
const SENT_GUID = 'sent-message-1';
const SENT_AT = Date.UTC(2026, 11, 3, 16, 30);
const DELIVERED_AT = SENT_AT + 4_000;
// Rounds of a send recorded while its message's delivery is synced, so more than one interleaving is likely run.
const RACE_ROUNDS = 4;
const CHATS: Record<string, PlainFields> = {
  [GROUP]: { service: 'iMessage', isGroup: true, displayName: 'Soccer Group', participants: [{ handle: '+15551234567', name: 'Jane Doe' }], lastMessageAt: new Date(SENT_AT) },
};
const ATTEMPT = { service: 'iMessage', method: 'chat', at: SENT_AT, result: 'sent' } as const;
const NOT_SENT = { reason: null, sentAt: null, deliveredAt: null, sentMessageGuid: null, attempts: [] };
// The tools that queue or change a send, and every other tool (each only reads).
const CHANGES_A_SEND = ['send_text', 'edit_send', 'cancel_send'];
const READ_ONLY_TOOLS = [
  'whoami',
  'list_chats',
  'read_thread',
  'search_messages',
  'search_chats',
  'messages_since',
  'list_trusted_people',
  'send_status',
  'list_pending_sends',
  'list_send_history',
  'sending_paused',
];
// Procedures only the Mac app may call, with input each would otherwise take.
const MAC_APP_ONLY = [
  { procedure: 'outbox.claim', call: (caller: Caller) => caller.outbox.claim({ requestId: randomUUID() }) },
  { procedure: 'outbox.markSending', call: (caller: Caller) => caller.outbox.markSending({ requestId: randomUUID() }) },
  {
    procedure: 'outbox.recordAttempt',
    call: (caller: Caller) => caller.outbox.recordAttempt({ requestId: randomUUID(), attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: SENT_GUID }),
  },
  { procedure: 'sync.pushMessages', call: (caller: Caller) => caller.sync.pushMessages({ messages: [syncedMessage(SENT_GUID)], chats: [] }) },
  { procedure: 'sync.wipe', call: (caller: Caller) => caller.sync.wipe() },
];

type Caller = ReturnType<typeof appRouter.createCaller>;
type Trpc = { status: number; data: Record<string, unknown> | undefined; code: string | undefined };

let agent: Connection;
let macApp: Connection;

beforeAll(async () => {
  // An MCP agent signed in as the owner, and the owner's Mac app, signed in for the bridge's public address.
  agent = await connectAsOwner();
  macApp = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL, 'Mac app');
});

beforeEach(clearSendState);
afterAll(clearSendState);

test('send_text to a phone number in any form queues it at once, normalized, and send_status shows it queued @TS001 @happyPath', async () => {
  // When the agent asks to send a text to a phone number written as people write it, with no requestId.
  const sent = await readToolAs(agent, 'send_text', { to: '(555) 123-4567', text: TEXT, askedBy: ASKED_BY_OWNER });

  // Then it is queued at once, under a requestId the bridge made.
  expect(sent).toMatchObject({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/), status: 'queued' });
  const requestId = sent['requestId'] as string;

  // And the outbox holds one request to the normalized handle, with the text's hash, made by the agent, and the default
  // limits.
  const [request, ...others] = await outboxDocuments();
  expect(others).toEqual([]);
  expect(request?.name).toMatch(new RegExp(`/outbox/${requestId}$`));
  expect(request?.fields).toMatchObject({
    to: { stringValue: '+15551234567' },
    text: { stringValue: TEXT },
    textHash: { stringValue: await textHash(TEXT) },
    status: { stringValue: 'queued' },
    createdBy: { stringValue: agent.clientId },
    askedBy: { mapValue: { fields: { kind: { stringValue: 'owner' } } } },
    maxAttempts: { integerValue: '15' },
    imessageAttemptsBeforeSms: { integerValue: '5' },
    attempts: { arrayValue: {} },
    sendAt: { nullValue: null },
    sentMessageGuid: { nullValue: null },
    reason: { nullValue: null },
    createdAt: { timestampValue: expect.any(String) },
    updatedAt: { timestampValue: expect.any(String) },
  });

  // And while the Mac is offline, send_status shows it queued, and it and the send history say the owner asked.
  expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({ requestId, to: '+15551234567', status: 'queued', ...NOT_SENT, askedBy: ASKED_BY_OWNER });
  expect(await readToolAs(agent, 'list_send_history', {})).toMatchObject({ sends: [{ requestId, askedBy: ASKED_BY_OWNER }] });

  // And a request stored before askedBy existed shows it as null.
  await writeFirestoreDocument(`outbox/${requestId}`, {}, ['askedBy']);
  expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({ requestId, askedBy: null });
});

test('send_text without askedBy, or with a malformed one, is invalid input, and nothing is stored @errorPath', async () => {
  // When the agent sends a text naming no basis, an unknown kind, or a trusted message with no usable messageGuid.
  for (const askedBy of [undefined, { kind: 'agent' }, { kind: 'trusted_message' }, { kind: 'trusted_message', messageGuid: 'a/b' }]) {
    const refused = await toolResultAs(agent, 'send_text', { to: '+15551234567', text: TEXT, ...(askedBy && { askedBy }) });

    // Then it is a tool error that quotes none of the text.
    expect(refused.isError).toBe(true);
    expect(toolText(refused)).not.toContain(TEXT);
  }
  // And through the router it is a bad request.
  const caller = appRouter.createCaller({ uid: 'owner', clientId: 'connector', macApp: false });
  await expect(caller.outbox.create({ requestId: randomUUID(), to: '+15551234567', text: TEXT } as never)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  // And the outbox holds nothing.
  expect(await outboxDocuments()).toEqual([]);
});

test.each([
  { recipient: 'an email address', to: ' Bob@Example.com ', status: 'queued', reason: null, stored: 'bob@example.com' },
  { recipient: 'an existing group chat', to: GROUP, status: 'queued', reason: null, stored: GROUP },
  { recipient: 'a chat that does not exist', to: 'iMessage;+;chat-unknown', status: 'failed', reason: 'chat_not_found', stored: 'iMessage;+;chat-unknown' },
  { recipient: 'something that is not a phone number', to: 'not-a-number', status: 'failed', reason: 'invalid_recipient', stored: 'not-a-number' },
  { recipient: 'an email address with no domain', to: 'a@b', status: 'failed', reason: 'invalid_recipient', stored: 'a@b' },
])('send_text to $recipient is $status, and send_status says why @TS002', async ({ to, status, reason, stored }) => {
  // Given the cloud copy holds the group chat.
  await seedCloudCopy(CHATS, {});

  // When the agent asks to send a text to that recipient.
  const requestId = randomUUID();
  expect(await readToolAs(agent, 'send_text', { requestId, to, text: TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ requestId, status });

  // Then send_status reports the request's status and why it failed, if it did.
  expect(await readToolAs(agent, 'send_status', { requestId })).toMatchObject({ requestId, to: stored, status, reason, sentAt: null, attempts: [] });
});

test('send_text with the same requestId and content answers the same request; with other content it is a conflict @TS003 @errorPath', async () => {
  // Given the agent asked to send a text under its own requestId.
  const requestId = randomUUID();
  expect(await readToolAs(agent, 'send_text', { requestId, to: '+1 555 123 4567', text: TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ requestId, status: 'queued' });
  const [before] = await outboxDocuments();

  // When it retries with the same recipient (written another way) and text.
  const retried = await readToolAs(agent, 'send_text', { requestId, to: '(555) 123-4567', text: TEXT, askedBy: ASKED_BY_OWNER });

  // Then it gets the same request back, marked as already existing, and the outbox still holds that one request.
  expect(retried).toMatchObject({ requestId, status: 'queued', alreadyExisted: true });
  expect(await outboxDocuments()).toEqual([before]);

  // When it sends other text under that requestId.
  const conflicting = await toolResultAs(agent, 'send_text', { requestId, to: '+15551234567', text: 'Something else', askedBy: ASKED_BY_OWNER });

  // Then it gets a tool error, and the request is unchanged.
  expect(conflicting.isError).toBe(true);
  expect(toolText(conflicting)).not.toContain('Something else');
  expect(await outboxDocuments()).toEqual([before]);
});

test('the Mac app claims a queued request once, marks it sending and records it sent @TS004 @happyPath', async () => {
  // Given a queued request.
  const requestId = await queuedRequest();

  // When the Mac app claims it, it gets the recipient, text and hash; a second claim gets nothing.
  expect(await macCall('outbox.claim', { requestId })).toMatchObject({ status: 200, data: { claimed: true, to: '+15551234567', text: TEXT, textHash: await textHash(TEXT) } });
  expect(await macCall('outbox.claim', { requestId })).toMatchObject({ status: 200, data: { claimed: false } });
  expect(await statusOf(requestId)).toMatchObject({ status: 'claimed' });

  // When it marks it sending and records the attempt that sent it.
  expect((await macCall('outbox.markSending', { requestId })).status).toBe(200);
  expect(await statusOf(requestId)).toMatchObject({ status: 'sending' });
  const recorded = await macCall('outbox.recordAttempt', { requestId, attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: SENT_GUID });
  expect(recorded.status).toBe(200);

  // Then the request is sent, with its sent time, the sent message and its one attempt.
  expect(await statusOf(requestId)).toMatchObject({
    status: 'sent',
    sentAt: expect.any(String),
    deliveredAt: null,
    sentMessageGuid: SENT_GUID,
    reason: null,
    attempts: [{ n: 1, service: 'iMessage', method: 'chat', at: new Date(SENT_AT).toISOString(), result: 'sent' }],
  });
});

test('the Mac app records a failed attempt with its reason @TS004 @errorPath', async () => {
  // Given a request the Mac app is sending.
  const requestId = await sendingRequest();

  // When it records an attempt that found no sent message, and the request's failure.
  const attempt = { ...ATTEMPT, result: 'no_match', error: 'no matching row' };
  expect((await macCall('outbox.recordAttempt', { requestId, attempt, outcome: 'failed', reason: 'not_sent' })).status).toBe(200);

  // Then the request waits to retry (F013) with that reason and attempt.
  expect(await statusOf(requestId)).toMatchObject({
    status: 'retry_wait',
    reason: 'not_sent',
    nextAttemptAt: expect.any(String),
    sentAt: null,
    attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'no_match', error: 'no matching row' }],
  });
});

test('an unconfirmed attempt ends the request unconfirmed with its reason, never claimed again @TS004 @errorPath', async () => {
  // Given a request the Mac app is sending.
  const requestId = await sendingRequest();

  // When it records an attempt osascript made but no row confirmed, without a reason and then with one.
  const attempt = { ...ATTEMPT, result: 'no_match' };
  expect(await macCall('outbox.recordAttempt', { requestId, attempt, outcome: 'unconfirmed' })).toMatchObject({ status: 400 });
  expect(await macCall('outbox.recordAttempt', { requestId, attempt, outcome: 'unconfirmed', reason: 'no_match' })).toMatchObject({ status: 200, data: { status: 'unconfirmed' } });

  // Then it may have gone out: unconfirmed for that reason, with its attempt, no next attempt, and no claim takes it.
  expect(await statusOf(requestId)).toMatchObject({ status: 'unconfirmed', reason: 'no_match', nextAttemptAt: null, sentAt: null, attempts: [{ n: 1, result: 'no_match' }] });
  expect(await macCall('outbox.claim', { requestId })).toMatchObject({ status: 200, data: { claimed: false } });
});

test('a text that differs only in line endings, trailing white space or Unicode form hashes the same; any other change does not', async () => {
  const hash = await textHash('Café at 7\nsee you');
  for (const variant of ['Café at 7\r\nsee you', 'Café at 7\rsee you', 'Café at 7\nsee you \n\n', 'Café at 7\nsee you']) expect(await textHash(variant), JSON.stringify(variant)).toBe(hash);
  for (const other of ['Café at 7\nsee you!', ' Café at 7\nsee you', 'café at 7\nsee you']) expect(await textHash(other), other).not.toBe(hash);
});

test.each([
  { transition: 'marking a queued request sending', setUp: queuedRequest, call: 'outbox.markSending', attempt: false },
  { transition: 'recording an attempt on a claimed request', setUp: claimedRequest, call: 'outbox.recordAttempt', attempt: true },
  { transition: 'marking a sent request sending', setUp: sentRequest, call: 'outbox.markSending', attempt: false },
  { transition: 'recording another attempt on a sent request', setUp: sentRequest, call: 'outbox.recordAttempt', attempt: true },
])('$transition is a conflict that changes nothing @TS004 @errorPath', async ({ setUp, call, attempt }) => {
  // Given a request in that state.
  const requestId = await setUp();
  const [before] = await outboxDocuments();

  // When the Mac app makes a transition the request's state does not allow.
  const input = attempt ? { requestId, attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: SENT_GUID } : { requestId };
  const refused = await macCall(call, input);

  // Then it is refused as a conflict, and the request is unchanged.
  expect(refused).toMatchObject({ status: 409, code: 'CONFLICT' });
  expect(await outboxDocuments()).toEqual([before]);
});

test('an unknown request has no status @TS004 @errorPath', async () => {
  const unknown = await toolResultAs(agent, 'send_status', { requestId: randomUUID() });
  expect(unknown.isError).toBe(true);
  expect(await macCall('outbox.status', { requestId: randomUUID() }, true)).toMatchObject({ status: 404, code: 'NOT_FOUND' });
});

test('a sent request is delivered when a later sync gives its message a delivered time @TS005 @happyPath', async () => {
  // Given a sent request whose message the sync then stores, not yet delivered.
  const requestId = await sentRequest();
  expect((await macCall('sync.pushMessages', { messages: [syncedMessage(SENT_GUID)], chats: [] })).status).toBe(200);
  expect(await statusOf(requestId)).toMatchObject({ status: 'sent', deliveredAt: null });

  // When a later sync gives that message its delivered time.
  expect((await macCall('sync.pushMessages', { updates: [{ messageGuid: SENT_GUID, deliveredAt: DELIVERED_AT }], chats: [] })).status).toBe(200);

  // Then the request is delivered at that time.
  expect(await statusOf(requestId)).toMatchObject({ status: 'delivered', deliveredAt: new Date(DELIVERED_AT).toISOString() });
});

test('a request whose message is stored already delivered goes straight to delivered @TS005', async () => {
  // Given the sync stored the sent message, delivered, before the Mac app recorded the send.
  expect((await macCall('sync.pushMessages', { messages: [syncedMessage(SENT_GUID, { deliveredAt: DELIVERED_AT })], chats: [] })).status).toBe(200);

  // When the Mac app records the attempt that sent it.
  const requestId = await sentRequest();

  // Then the request is delivered at the message's delivered time.
  expect(await statusOf(requestId)).toMatchObject({ status: 'delivered', sentAt: expect.any(String), deliveredAt: new Date(DELIVERED_AT).toISOString() });
});

test('a send recorded while the sync delivers its message ends delivered, whichever lands first @TS005', async () => {
  for (let round = 1; round <= RACE_ROUNDS; round += 1) {
    // Given a request being sent, whose message the sync stored, not yet delivered.
    const messageGuid = `${SENT_GUID}-race-${round}`;
    const requestId = await sendingRequest();
    expect((await macCall('sync.pushMessages', { messages: [syncedMessage(messageGuid)], chats: [] })).status).toBe(200);

    // When the Mac app records the send while a sync gives that message its delivered time.
    const [recorded, synced] = await Promise.all([
      macCall('outbox.recordAttempt', { requestId, attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: messageGuid }),
      macCall('sync.pushMessages', { updates: [{ messageGuid, deliveredAt: DELIVERED_AT }], chats: [] }),
    ]);
    expect([recorded.status, synced.status]).toEqual([200, 200]);

    // Then the request is delivered at that time, never left sent.
    expect(await statusOf(requestId)).toMatchObject({ status: 'delivered', deliveredAt: new Date(DELIVERED_AT).toISOString() });
  }
});

test('a sent request fails when its message is synced with a send error @TS005 @errorPath', async () => {
  // Given a sent request.
  const requestId = await sentRequest();

  // When the sync stores its message with a send error.
  expect((await macCall('sync.pushMessages', { messages: [syncedMessage(SENT_GUID, { error: 22 })], chats: [] })).status).toBe(200);

  // Then the request is failed with a send error.
  expect(await statusOf(requestId)).toMatchObject({ status: 'failed', reason: 'send_error', deliveredAt: null });
});

test.each(MAC_APP_ONLY)('$procedure refuses a caller that is not the Mac app @TS006 @errorPath', async ({ call }) => {
  const caller = appRouter.createCaller({ uid: 'owner', clientId: 'connector', macApp: false });
  await expect(call(caller)).rejects.toSatisfy((error) => error instanceof TRPCError && error.code === 'FORBIDDEN');
});

test('the MCP tools let an agent send and check a text, and nothing more of the outbox @TS006', async () => {
  // When the agent lists the tools.
  const client = await connectMcp(await freshAccessToken(agent));
  const { tools } = await client.listTools().finally(() => client.close());

  // Then it can send a text and check its status, and none claims or finishes a send.
  const names = tools.map(({ name }) => name);
  expect(names).toEqual(expect.arrayContaining(['send_text', 'send_status']));
  // (F019's sending_paused only reads whether sending is paused.)
  expect(names.filter((name) => name !== 'sending_paused' && /claim|sending|attempt|finish|mark/i.test(name))).toEqual([]);
  const tool = (name: string) => tools.find((listed) => listed.name === name);
  const sendText = tool('send_text');
  expect(sendText?.description).toMatch(/requestId/);
  expect(sendText?.description).toMatch(/send_status/);
  // And the tools that queue or change a send are marked destructive and reaching outside (safe to retry); every read
  // tool is read-only.
  for (const name of CHANGES_A_SEND) expect(tool(name)?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
  for (const name of READ_ONLY_TOOLS) expect(tool(name)?.annotations, name).toMatchObject({ readOnlyHint: true });
  expect(tools.map(({ name }) => name).sort()).toEqual([...CHANGES_A_SEND, ...READ_ONLY_TOOLS].sort());
  // And send_text, send_status and the history name askedBy.
  for (const name of ['send_text', 'send_status', 'list_send_history']) expect(tool(name)?.description, name).toMatch(/askedBy/);
  // And the tools that name the statuses say what unconfirmed means.
  for (const name of ['send_status', 'list_send_history']) expect(tools.find((tool) => tool.name === name)?.description, name).toMatch(/unconfirmed \(.*may have been sent.*check Messages/i);
});

test('no status, error or log line carries the text or recipient @TS007 @errorPath', async () => {
  // Given every log line the bridge's procedures write in this process is watched, while a request goes through its
  // whole lifecycle, a conflicting retry included, each call made as its caller makes it.
  const lines = watchLogs();
  const requestId = randomUUID();
  const to = '+15559876543';
  const owner = (macApp: boolean) => appRouter.createCaller({ uid: 'owner', clientId: macApp ? 'mac-app' : 'connector', macApp });
  await owner(false).outbox.create({ requestId, to, text: TEXT, askedBy: ASKED_BY_OWNER });
  await expect(owner(false).outbox.create({ requestId, to, text: 'Other text', askedBy: ASKED_BY_OWNER })).rejects.toSatisfy((error) => error instanceof TRPCError && error.code === 'CONFLICT');
  await owner(true).outbox.claim({ requestId });
  await owner(true).outbox.markSending({ requestId });
  await owner(true).outbox.recordAttempt({ requestId, attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: SENT_GUID });
  await owner(true).sync.pushMessages({ messages: [syncedMessage(SENT_GUID, { deliveredAt: DELIVERED_AT })], chats: [] });
  const status = await owner(false).outbox.status({ requestId });

  // Then the request was logged at each step by requestId and status, and no line carries its text or recipient.
  expect(status.status).toBe('delivered');
  expect(lines.some((line) => line.includes(requestId))).toBe(true);
  for (const line of lines) {
    expect(line).not.toContain(TEXT);
    expect(line).not.toContain('Other text');
    expect(line).not.toContain(to);
  }

  // And neither the status nor a refusal over /trpc carries the text.
  expect(JSON.stringify(status)).not.toContain(TEXT);
  const refused = await requestTrpc(await freshAccessToken(macApp), 'outbox.create', { requestId, to, text: 'Other text', askedBy: ASKED_BY_OWNER });
  expect(refused.status).toBe(409);
  expect(await refused.text()).not.toMatch(/Other text|5559876543/);
  const statusTool = await toolResultAs(agent, 'send_status', { requestId });
  expect(toolText(statusTool)).not.toContain(TEXT);
});

test('the outbox procedures need the API version the bridge speaks (6 or later) @TS007 @errorPath', async () => {
  expect(API_VERSION).toBeGreaterThanOrEqual(6);
  const behind = await requestTrpc(await freshAccessToken(macApp), 'outbox.claim', { requestId: randomUUID() }, { apiVersion: API_VERSION - 1 });
  expect(behind.status).toBe(INCOMPATIBLE_API_VERSION_STATUS);
  expect(await behind.json()).toMatchObject({ error: INCOMPATIBLE_API_VERSION_ERROR, apiVersion: API_VERSION });
});

/** A request the agent queued to Jane's number: its requestId. */
async function queuedRequest(): Promise<string> {
  const requestId = randomUUID();
  expect(await readToolAs(agent, 'send_text', { requestId, to: '+15551234567', text: TEXT, askedBy: ASKED_BY_OWNER })).toMatchObject({ status: 'queued' });
  return requestId;
}

/** A queued request the Mac app claimed. */
async function claimedRequest(): Promise<string> {
  const requestId = await queuedRequest();
  expect(await macCall('outbox.claim', { requestId })).toMatchObject({ data: { claimed: true } });
  return requestId;
}

/** A claimed request the Mac app marked sending. */
async function sendingRequest(): Promise<string> {
  const requestId = await claimedRequest();
  expect((await macCall('outbox.markSending', { requestId })).status).toBe(200);
  return requestId;
}

/** A request the Mac app sent as SENT_GUID. */
async function sentRequest(): Promise<string> {
  const requestId = await sendingRequest();
  expect((await macCall('outbox.recordAttempt', { requestId, attempt: ATTEMPT, outcome: 'sent', sentMessageGuid: SENT_GUID })).status).toBe(200);
  return requestId;
}

/** A /trpc call as the owner's Mac app: its status, and its data or error code. */
async function macCall(procedure: string, input: unknown, query = false): Promise<Trpc> {
  const response = await requestTrpc(await freshAccessToken(macApp), procedure, input, { query });
  const body = (await response.json()) as { result?: { data?: Record<string, unknown> }; error?: { data?: { code?: string } } };
  return { status: response.status, data: body.result?.data, code: body.error?.data?.code };
}

/** What send_status gives the agent for this request. */
function statusOf(requestId: string): Promise<Record<string, unknown>> {
  return readToolAs(agent, 'send_status', { requestId });
}

/** A message as the Mac app's sync pushes it: the owner's, sent with no error and not delivered, unless overridden. */
function syncedMessage(messageGuid: string, overrides: { deliveredAt?: number; error?: number } = {}) {
  return {
    messageGuid,
    chatGuid: 'iMessage;-;+15551234567',
    rowid: 1,
    isFromMe: true,
    senderHandle: null,
    senderName: null,
    service: 'iMessage' as const,
    text: TEXT,
    isOtp: false,
    sentAt: SENT_AT,
    deliveredAt: null,
    readAt: null,
    error: 0,
    ...overrides,
  };
}

/** Every line console.log, console.warn and console.error write from now to the end of the test. */
function watchLogs(): string[] {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
  }
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  return lines;
}

