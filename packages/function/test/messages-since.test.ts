// F011: an MCP agent fetches every message stored since its last check, with an opaque cursor, from the cloud copy
// (no Mac is involved: messages are seeded as the sync stores them, with chat.db ROWIDs, and a rebuild's wipe is called
// through /trpc as the Mac app calls it). TS001: a starting cursor, then exactly the new messages, in ROWID order.
// TS002: paging a backlog with no gaps or repeats. TS003: one-time codes left out while the cursor moves past them.
// TS004: a rebuild makes old cursors stale. TS005: bad cursors and limits are tool errors. TS006: the untrusted-content
// notice. TS007: every wipe call increments system/settings' syncEpoch and still deletes only messages and chats.
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { API_VERSION, API_VERSION_HEADER } from '../src/api-contract.js';
import { UNTRUSTED_NOTICE } from '../src/mcp.js';
import {
  clearCloudCopy,
  collectionDocuments,
  connectAsOwner,
  connectMcp,
  type Connection,
  connectWith,
  deleteDocuments,
  type FirestoreDocument,
  freshAccessToken,
  messageGuids,
  ownerIdToken,
  type PlainFields,
  PUBLIC_BASE_URL,
  readToolAs,
  seedCloudCopy,
  type ToolResult,
  toolResultAs,
  toolText,
  writeFirestoreDocument,
} from './support.js';

const JANE = '+15551234567';
const BOB = 'bob@example.com';
const GROUP = 'iMessage;+;chat-soccer';
const DM_JANE = `iMessage;-;${JANE}`;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));
const iso = (minute: number) => at(minute).toISOString();
const JANE_IN = { handle: JANE, name: 'Jane Doe' };
const BOB_IN = { handle: BOB, name: 'Bob Smith' };
const CHATS: Record<string, PlainFields> = {
  [DM_JANE]: { service: 'iMessage', isGroup: false, displayName: 'Jane Doe', participants: [JANE_IN], lastMessageAt: at(50) },
  [GROUP]: { service: 'iMessage', isGroup: true, displayName: 'Soccer Group', participants: [JANE_IN, BOB_IN], lastMessageAt: at(40) },
};
const FROM_JANE = { isFromMe: false, senderHandle: JANE, senderName: 'Jane Doe' };
const FROM_BOB = { isFromMe: false, senderHandle: BOB, senderName: 'Bob Smith' };
const FROM_ME = { isFromMe: true, senderHandle: null, senderName: null };
const ME = { handle: null, name: null, isMe: true };
const unchanged = { edited: null, unsent: false, replyToGuid: null };
const GROUP_SUMMARY = { chatGuid: GROUP, name: 'Soccer Group', isGroup: true };
const DM_SUMMARY = { chatGuid: DM_JANE, name: 'Jane Doe', isGroup: false };
// The history stored before the agent first checks: three messages.
const OLD_HISTORY: Record<string, PlainFields> = {
  'old-1': { ...FROM_JANE, chatGuid: DM_JANE, rowid: 1, text: 'Old news', sentAt: at(1) },
  'old-2': { ...FROM_ME, chatGuid: DM_JANE, rowid: 2, text: 'Older reply', sentAt: at(2) },
  'old-3': { ...FROM_BOB, chatGuid: GROUP, rowid: 3, text: 'Old group note', sentAt: at(3) },
};
// What a sync stores after that check (Messages IDs not in ROWID order, so the order can only come from the ROWID).
const NEW_MESSAGES: Record<string, PlainFields> = {
  'z-new-first': { ...FROM_JANE, chatGuid: GROUP, rowid: 4, text: 'Practice moved to 6', sentAt: at(10), reactions: [{ from: BOB, type: 'like', at: at(11) }] },
  'a-new-second': { ...FROM_ME, chatGuid: DM_JANE, rowid: 5, text: 'On my way', sentAt: at(12) },
  'm-new-third': { ...FROM_BOB, chatGuid: GROUP, rowid: 6, text: 'See you there', sentAt: at(13) },
};
const NEW_HITS = [
  {
    messageGuid: 'z-new-first',
    sentAt: iso(10),
    service: 'iMessage',
    from: { ...JANE_IN, isMe: false },
    text: 'Practice moved to 6',
    ...unchanged,
    reactions: [{ from: { ...BOB_IN, isMe: false }, type: 'like', at: iso(11) }],
    chat: GROUP_SUMMARY,
  },
  { messageGuid: 'a-new-second', sentAt: iso(12), service: 'iMessage', from: ME, text: 'On my way', ...unchanged, reactions: [], chat: DM_SUMMARY },
  { messageGuid: 'm-new-third', sentAt: iso(13), service: 'iMessage', from: { ...BOB_IN, isMe: false }, text: 'See you there', ...unchanged, reactions: [], chat: GROUP_SUMMARY },
];
const NOTHING_NEW = { messages: [], hasMore: false };

let agent: Connection;
let macApp: Connection;

beforeAll(async () => {
  // An MCP agent signed in as the owner, for the /mcp resource; and the owner's Mac app, for the bridge's public address.
  agent = await connectAsOwner();
  macApp = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL, 'Mac app');
});

beforeEach(async () => {
  await clearCloudCopy();
  await clearSystem();
});

afterAll(async () => {
  await clearCloudCopy();
  await clearSystem();
});

test('messages_since with no cursor gives a starting cursor; with it, exactly the messages stored since, in order @TS001 @happyPath', async () => {
  // Given the cloud copy holds some history.
  await seedCloudCopy(CHATS, OLD_HISTORY);

  // When the agent calls messages_since with no cursor.
  const start = await readTool({});

  // Then it gets a cursor and no messages: it starts from now.
  expect(start).toMatchObject({ notice: UNTRUSTED_NOTICE, ...NOTHING_NEW, cursor: expect.any(String) });

  // When new messages are stored, and the agent calls with that cursor.
  await seedCloudCopy(CHATS, NEW_MESSAGES);
  const page = await readTool({ cursor: start['cursor'] });

  // Then it gets exactly the new messages, in ROWID order, each with its sender's name and its chat, and a next cursor.
  expect(page).toMatchObject({ messages: NEW_HITS, hasMore: false, cursor: expect.any(String) });
  expect(page['cursor']).not.toBe(start['cursor']);

  // When the agent calls again with the next cursor.
  const again = await readTool({ cursor: page['cursor'] });

  // Then nothing is new, and the cursor stays where it was.
  expect(again).toMatchObject({ ...NOTHING_NEW, cursor: page['cursor'] });
});

test('messages_since pages a backlog in ROWID order with no gaps or repeats @TS002 @happyPath', async () => {
  // Given the agent took a starting cursor while the cloud copy was empty.
  const start = await readTool({});
  // And then 25 messages were stored.
  const backlog = Object.fromEntries(
    Array.from({ length: 25 }, (_, n) => [backlogGuid(n), { ...FROM_JANE, chatGuid: DM_JANE, rowid: n + 1, text: `Backlog ${n}`, sentAt: at(n) }]),
  );
  await seedCloudCopy(CHATS, backlog);

  // When the agent pages with limit 10, passing each page's cursor, while hasMore is true.
  const pages = await pagesFrom(start['cursor'], 10);

  // Then it gets pages of 10, 10 and 5, hasMore true, true, then false.
  expect(pages.map((page) => [messageGuids(page).length, page['hasMore']])).toEqual([
    [10, true],
    [10, true],
    [5, false],
  ]);
  // And together they hold every message once, in ROWID order.
  expect(pages.flatMap(messageGuids)).toEqual(Array.from({ length: 25 }, (_, n) => backlogGuid(n)));
});

test('messages_since leaves one-time codes out @TS003 @happyPath', async () => {
  // Given the agent took a starting cursor.
  await seedCloudCopy(CHATS, OLD_HISTORY);
  const start = await readTool({});
  // And then a message, a one-time code and another message were stored.
  await seedCloudCopy(CHATS, {
    'before-code': { ...FROM_JANE, chatGuid: DM_JANE, rowid: 10, text: 'Code coming', sentAt: at(20) },
    'the-code': { ...FROM_BOB, chatGuid: GROUP, rowid: 11, text: 'Your code is 482913', sentAt: at(21), isOtp: true },
    'after-code': { ...FROM_JANE, chatGuid: DM_JANE, rowid: 12, text: 'Got it?', sentAt: at(22) },
  });

  // When the agent calls with that cursor.
  const page = await readTool({ cursor: start['cursor'] });

  // Then the one-time code is absent; the messages around it are there, in order.
  expect(messageGuids(page)).toEqual(['before-code', 'after-code']);
  expect(JSON.stringify(page)).not.toContain('482913');
});

test('a page of only one-time codes gives no messages, and its cursor moves past them @TS003 @happyPath', async () => {
  // Given the agent took a starting cursor.
  await seedCloudCopy(CHATS, OLD_HISTORY);
  const start = await readTool({});
  // And then three one-time codes, a message whose chat isn't stored, and a message were stored.
  await seedCloudCopy(CHATS, {
    ...Object.fromEntries([1, 2, 3].map((n) => [`code-${n}`, { ...FROM_BOB, chatGuid: GROUP, rowid: 20 + n, text: `Pass code 77310${n}`, sentAt: at(30 + n), isOtp: true }])),
    'no-chat': { ...FROM_JANE, chatGuid: 'iMessage;-;+15559990000', rowid: 24, text: 'Chat not stored', sentAt: at(34) },
    'after-codes': { ...FROM_JANE, chatGuid: DM_JANE, rowid: 25, text: 'Did the codes work?', sentAt: at(35) },
  });

  // When the agent calls with that cursor and limit 3.
  const codes = await readTool({ cursor: start['cursor'], limit: 3 });

  // Then it gets no messages, but its cursor moved, and hasMore says there may be more.
  expect(codes).toMatchObject({ messages: [], hasMore: true });
  expect(codes['cursor']).not.toBe(start['cursor']);

  // When the agent calls with the next cursor.
  const rest = await readTool({ cursor: codes['cursor'], limit: 3 });

  // Then it gets only the message after the codes (the one whose chat isn't stored is passed over), and no code again.
  expect(rest).toMatchObject({ hasMore: false });
  expect(messageGuids(rest)).toEqual(['after-codes']);
  expect(JSON.stringify([codes, rest])).not.toContain('77310');
});

test('a rebuild makes an old cursor stale; a fresh cursor then works @TS004 @errorPath', async () => {
  // Given the agent took a cursor.
  await seedCloudCopy(CHATS, OLD_HISTORY);
  const old = await readTool({});

  // When the owner's Mac app rebuilds the cloud copy: it wipes it through /trpc until done, then reloads it.
  await wipeUntilDone();
  await seedCloudCopy(CHATS, OLD_HISTORY);

  // Then the old cursor is stale: no messages, no cursor, so the agent knows to start again.
  expect(await readTool({ cursor: old['cursor'] })).toEqual({ notice: UNTRUSTED_NOTICE, stale: true, cursor: null, ...NOTHING_NEW });

  // When the agent takes a fresh cursor, and then a message is stored.
  const fresh = await readTool({});
  expect(fresh['cursor']).not.toBe(old['cursor']);
  await seedCloudCopy(CHATS, { 'after-rebuild': { ...FROM_JANE, chatGuid: DM_JANE, rowid: 7, text: 'After the rebuild', sentAt: at(40) } });

  // Then the fresh cursor gives that message.
  const page = await readTool({ cursor: fresh['cursor'] });
  expect(page).not.toHaveProperty('stale');
  expect(messageGuids(page)).toEqual(['after-rebuild']);
});

test.each([
  { problem: 'a cursor that is not one', args: { cursor: 'abc' } },
  { problem: 'a cursor with a non-numeric epoch', args: { cursor: 'v1.x.1' } },
  { problem: 'a cursor with a negative epoch', args: { cursor: 'v1.-1.5' } },
  { problem: 'a cursor of another version', args: { cursor: 'v2.0.1' } },
  { problem: 'a limit of 0', args: { limit: 0 } },
  { problem: 'a limit of 101', args: { limit: 101 } },
])('messages_since with $problem is a tool error that does not echo the input @TS005 @errorPath', async ({ args }) => {
  // When the agent calls messages_since with that input.
  const result = await toolResult(args);

  // Then it gets a tool error, with no messages or cursor in it, that quotes none of the input.
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const text = toolText(result);
  for (const value of Object.values(args).map(String)) expect(text).not.toContain(value);
});

test('every messages_since result carries the untrusted-content notice, and the tool says so @TS006 @happyPath', async () => {
  // Given a starting cursor, a page with messages, an empty page, and a stale cursor.
  await seedCloudCopy(CHATS, OLD_HISTORY);
  const start = await toolResult({});
  const cursor = (start.structuredContent as { cursor: string }).cursor;
  await seedCloudCopy(CHATS, NEW_MESSAGES);
  const page = await toolResult({ cursor });
  const empty = await toolResult({ cursor: (page.structuredContent as { cursor: string }).cursor });
  await wipeUntilDone();
  const stale = await toolResult({ cursor });

  // When the agent lists the tools.
  const client = await connectMcp(await freshAccessToken(agent));
  const { tools } = await client.listTools().finally(() => client.close());

  // Then the tool is read-only, and its description says message content is untrusted and how to use the cursor.
  const tool = tools.find((candidate) => candidate.name === 'messages_since');
  expect(tool?.description).toMatch(/untrusted/i);
  expect(tool?.description).toMatch(/cursor/);
  expect(tool?.description).toMatch(/stale/);
  expect(tool?.annotations?.readOnlyHint).toBe(true);
  // And every result carries the notice, in its structured content and in its text, which is that same content.
  for (const result of [start, page, empty, stale]) {
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ notice: UNTRUSTED_NOTICE });
    expect(JSON.parse(toolText(result))).toEqual(result.structuredContent);
  }
});

test("each sync.wipe call increments system/settings' syncEpoch, and deletes only messages and chats @TS007 @happyPath", async () => {
  // Given system/settings holds an owner setting and syncEpoch 5, system/trustedUsers holds an entry, and the cloud copy
  // holds messages and chats.
  await writeFirestoreDocument('system/settings', { data: { mapValue: { fields: { sendsPaused: { booleanValue: true }, syncEpoch: { integerValue: '5' } } } } });
  await writeFirestoreDocument('system/trustedUsers', { entries: { arrayValue: { values: [{ mapValue: { fields: { id: { stringValue: 't-1' }, phone: { stringValue: JANE } } } }] } } });
  const trusted = await systemDocument('trustedUsers');
  await seedCloudCopy(CHATS, OLD_HISTORY);

  // When the Mac app calls sync.wipe three times: messages, then chats, then with nothing left.
  const epochs: (string | undefined)[] = [];
  for (let call = 0; call < 3; call += 1) {
    await wipe();
    epochs.push(syncEpochOf(await systemDocument('settings')));
  }

  // Then each call incremented syncEpoch, even the one that deleted nothing.
  expect(epochs).toEqual(['6', '7', '8']);
  // And the owner setting and the trusted list are as they were, and the cloud copy is empty.
  expect((await systemDocument('settings'))?.fields).toMatchObject({ data: { mapValue: { fields: { sendsPaused: { booleanValue: true } } } } });
  expect(await systemDocument('trustedUsers')).toEqual(trusted);
  expect([await collectionDocuments('messages'), await collectionDocuments('chats')]).toEqual([[], []]);
});

test('a sync.wipe with no system/settings stored starts syncEpoch at 1 @TS007 @happyPath', async () => {
  // Given no system/settings document is stored (syncEpoch 0).
  // When the Mac app calls sync.wipe once.
  await wipe();

  // Then system/settings holds syncEpoch 1.
  expect(syncEpochOf(await systemDocument('settings'))).toBe('1');
});

/** Calls messages_since as the agent and expects a successful result: its structured content. */
function readTool(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return readToolAs(agent, 'messages_since', args);
}

/** Calls messages_since as the agent: its whole result. */
function toolResult(args: Record<string, unknown>): Promise<ToolResult> {
  return toolResultAs(agent, 'messages_since', args);
}

/** Every page from this cursor, `limit` at a time, passing each page's cursor, while hasMore is true. */
async function pagesFrom(cursor: unknown, limit: number): Promise<Record<string, unknown>[]> {
  const pages: Record<string, unknown>[] = [];
  for (let next = cursor, more = true; more && pages.length < 10; ) {
    const page = await readTool({ cursor: next, limit });
    pages.push(page);
    [next, more] = [page['cursor'], page['hasMore'] === true];
  }
  return pages;
}

function backlogGuid(n: number): string {
  return `backlog-${String(24 - n).padStart(2, '0')}`;
}

/** POST /trpc/sync.wipe as the Mac app does: its bearer token, at the app's API version; the call's result. */
async function wipe(): Promise<{ deleted: number; done: boolean }> {
  const response = await fetch(new URL('/trpc/sync.wipe', PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { authorization: `Bearer ${await freshAccessToken(macApp)}`, [API_VERSION_HEADER]: String(API_VERSION), 'content-type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { data: { deleted: number; done: boolean } } }).result.data;
}

/** Calls sync.wipe until it says the cloud copy is empty, as a rebuild does. */
async function wipeUntilDone(): Promise<void> {
  for (let calls = 0; !(await wipe()).done && calls < 10; calls += 1);
}

async function systemDocument(id: string): Promise<FirestoreDocument | undefined> {
  return (await collectionDocuments('system')).find(({ name }) => name.endsWith(`/system/${id}`));
}

function syncEpochOf(settings: FirestoreDocument | undefined): string | undefined {
  const data = settings?.fields?.['data'] as { mapValue?: { fields?: Record<string, { integerValue?: string }> } } | undefined;
  return data?.mapValue?.fields?.['syncEpoch']?.integerValue;
}

async function clearSystem(): Promise<void> {
  await deleteDocuments(await collectionDocuments('system'));
}
