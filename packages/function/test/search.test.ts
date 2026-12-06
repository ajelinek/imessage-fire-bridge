// F010: an MCP agent searches the owner's messages by words (filtered by chat, sender and sent time) and the chats by
// name, from the cloud copy only (no Mac is involved in these tests). The Firestore emulator cannot run Pipeline
// search(), so these run against the bridge's emulator-only search engine (message-search.ts). TS001: words, newest
// first, with sender names and each hit's chat. TS002: filters. TS003: chat names. TS004: the per-call cap. TS005:
// one-time codes never appear nor take a place. TS006: the untrusted-content notice, and bad calls are tool errors.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { TRUST_NOTICE } from '../src/mcp.js';
import {
  chatGuids,
  clearCloudCopy,
  connectAsOwner,
  connectMcp,
  type Connection,
  freshAccessToken,
  messageGuids,
  type PlainFields,
  readToolAs,
  seedCloudCopy,
  type ToolResult,
  toolResultAs,
  toolText,
} from './support.js';

const JANE = '+15551234567';
const BOB = 'bob@example.com';
const GROUP = 'iMessage;+;chat-soccer';
const PARENTS = 'iMessage;+;chat-parents';
const DM_JANE = `iMessage;-;${JANE}`;
const DM_BOB = `SMS;-;${BOB}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 9, minute));
const iso = (minute: number) => at(minute).toISOString();
// The bulk messages that all match "picnic": 30 of them, a minute apart from minute 100, newest last.
const PICNICS = 30;
const PICNIC_START = 100;
const picnicGuid = (n: number) => `p${String(n).padStart(2, '0')}`;

const JANE_IN = { handle: JANE, name: 'Jane Doe' };
const BOB_IN = { handle: BOB, name: 'Bob Smith' };
const CHATS: Record<string, PlainFields> = {
  [DM_JANE]: { service: 'iMessage', isGroup: false, displayName: 'Jane Doe', participants: [JANE_IN], lastMessageAt: at(50) },
  [GROUP]: { service: 'iMessage', isGroup: true, displayName: 'Soccer Group', participants: [JANE_IN, BOB_IN], lastMessageAt: at(40) },
  [DM_BOB]: { service: 'SMS', isGroup: false, displayName: 'Bob Smith', participants: [BOB_IN], lastMessageAt: at(30) },
  [PARENTS]: { service: 'iMessage', isGroup: true, displayName: 'Soccer Parents', participants: [BOB_IN], lastMessageAt: at(20) },
};
const FROM_JANE = { isFromMe: false, senderHandle: JANE, senderName: 'Jane Doe' };
const FROM_BOB = { isFromMe: false, senderHandle: BOB, senderName: 'Bob Smith' };
const FROM_ME = { isFromMe: true, senderHandle: null, senderName: null };
const MESSAGES: Record<string, PlainFields> = {
  'd1-jane-group': { ...FROM_JANE, chatGuid: GROUP, text: 'Dinner on Friday?', sentAt: at(1), reactions: [{ from: BOB, type: 'like', at: at(2) }] },
  'd2-bob-group': { ...FROM_BOB, chatGuid: GROUP, text: 'Friday works. Dinner at 7', sentAt: at(3) },
  'd3-me-dm': { ...FROM_ME, chatGuid: DM_JANE, text: 'dinner friday with the kids', sentAt: at(5) },
  'n1-dinner-only': { ...FROM_JANE, chatGuid: DM_JANE, text: 'Dinner tonight?', sentAt: at(6) },
  'n2-friday-only': { ...FROM_JANE, chatGuid: GROUP, text: 'Friday practice is on', sentAt: at(7) },
  'otp-dinner': { ...FROM_BOB, chatGuid: DM_BOB, service: 'SMS', text: 'Friday dinner code 482913', sentAt: at(8), isOtp: true },
  ...Object.fromEntries(
    Array.from({ length: PICNICS }, (_, n) => [picnicGuid(n), { ...FROM_BOB, chatGuid: PARENTS, text: `Picnic plan ${n}`, sentAt: at(PICNIC_START + n) }]),
  ),
  // One-time codes that match "picnic" and are newer than every picnic message.
  ...Object.fromEntries(
    [1, 2, 3].map((n) => [`otp-picnic-${n}`, { ...FROM_BOB, chatGuid: PARENTS, text: `Picnic pass code 77310${n}`, sentAt: at(200 + n), isOtp: true }]),
  ),
};

const ME = { handle: null, name: null, isMe: true };
const JANE_PERSON = { ...JANE_IN, isMe: false };
const BOB_PERSON = { ...BOB_IN, isMe: false };
const GROUP_SUMMARY = { chatGuid: GROUP, name: 'Soccer Group', isGroup: true };
const unchanged = { trust: 'untrusted', edited: null, unsent: false, replyToGuid: null };
const DINNER_FRIDAY = [
  { messageGuid: 'd3-me-dm', sentAt: iso(5), service: 'iMessage', from: ME, text: 'dinner friday with the kids', ...unchanged, trust: 'owner', reactions: [], chat: { chatGuid: DM_JANE, name: 'Jane Doe', isGroup: false } },
  { messageGuid: 'd2-bob-group', sentAt: iso(3), service: 'iMessage', from: BOB_PERSON, text: 'Friday works. Dinner at 7', ...unchanged, reactions: [], chat: GROUP_SUMMARY },
  {
    messageGuid: 'd1-jane-group',
    sentAt: iso(1),
    service: 'iMessage',
    from: JANE_PERSON,
    text: 'Dinner on Friday?',
    ...unchanged,
    reactions: [{ from: BOB_PERSON, type: 'like', at: iso(2) }],
    chat: GROUP_SUMMARY,
  },
];

let agent: Connection;

beforeAll(async () => {
  await clearCloudCopy();
  await seedCloudCopy(CHATS, MESSAGES);
  // An MCP agent signed in as the owner, for the /mcp resource.
  agent = await connectAsOwner();
});

afterAll(clearCloudCopy);

test('search_messages finds the messages with every word, newest first, with sender names and their chat @TS001 @happyPath', async () => {
  // Given the cloud copy holds messages with both "dinner" and "friday", some with only one, and a one-time code with both.
  // When the agent searches for "dinner friday".
  const result = await readTool('search_messages', { query: 'dinner friday' });

  // Then only the messages with both words come back, newest first, each with its sender's name (the owner as "me"),
  // reactors' names, and its chat's guid, name and group flag, so the thread can be opened.
  expect(result['messages']).toEqual(DINNER_FRIDAY);
  // And the one-time code is not among them.
  expect(JSON.stringify(result)).not.toContain('482913');
});

test.each([
  { filter: 'a chat', args: { chatGuid: GROUP }, found: ['d2-bob-group', 'd1-jane-group'] },
  { filter: 'a sender, in a common phone form', args: { person: '(555) 123-4567' }, found: ['d1-jane-group'] },
  { filter: 'a sender, by email in any case', args: { person: 'Bob@Example.COM' }, found: ['d2-bob-group'] },
  { filter: 'a sent-time range, after inclusive and before exclusive', args: { after: iso(3), before: iso(5) }, found: ['d2-bob-group'] },
  { filter: 'only after', args: { after: iso(3) }, found: ['d3-me-dm', 'd2-bob-group'] },
  { filter: 'only before', args: { before: iso(3) }, found: ['d1-jane-group'] },
  { filter: 'a chat and a sender', args: { chatGuid: GROUP, person: BOB }, found: ['d2-bob-group'] },
  { filter: 'a chat and a time range', args: { chatGuid: GROUP, after: iso(2), before: iso(60) }, found: ['d2-bob-group'] },
  { filter: 'an unknown chat', args: { chatGuid: 'iMessage;-;+15559990000' }, found: [] },
  { filter: 'a sender in no chat', args: { person: '+15550000000' }, found: [] },
])('search_messages filtered by $filter finds only those messages @TS002 @happyPath', async ({ args, found }) => {
  // When the agent searches for "dinner friday" with that filter.
  const result = await readTool('search_messages', { query: 'dinner friday', ...args });

  // Then only the matching messages that pass the filter come back, newest first.
  expect(messageGuids(result)).toEqual(found);
});

test.each([
  { query: 'soccer', found: [GROUP, PARENTS] },
  { query: 'jane', found: [DM_JANE] },
  { query: 'Soccer group', found: [GROUP] },
  { query: 'tennis', found: [] },
])('search_chats "$query" finds the chats by name, most recently active first @TS003 @happyPath', async ({ query, found }) => {
  // When the agent searches the chats by a name or part of one.
  const result = await readTool('search_chats', { query });

  // Then the chats whose name has every word come back, most recently active first (none when no name matches).
  expect(chatGuids(result)).toEqual(found);
});

test('search_chats gives each chat as list_chats does @TS003 @happyPath', async () => {
  // When the agent searches the chats for "jane".
  const result = await readTool('search_chats', { query: 'jane' });

  // Then the chat carries its name, group flag, service, participants and last message time.
  expect(result['chats']).toEqual([{ chatGuid: DM_JANE, name: 'Jane Doe', isGroup: false, service: 'iMessage', participants: [JANE_IN], lastMessageAt: iso(50) }]);
});

test.each([
  { limit: undefined, count: 20 },
  { limit: 5, count: 5 },
  { limit: 50, count: PICNICS },
])('search_messages gives at most the per-call cap: limit $limit gives $count @TS004 @TS005 @happyPath', async ({ limit, count }) => {
  // Given 30 messages match "picnic", and three newer one-time codes match it too.
  // When the agent searches for "picnic" with that limit (20 when none is given).
  const result = await readTool('search_messages', { query: 'picnic', ...(limit === undefined ? {} : { limit }) });

  // Then it gets the newest `count` picnic messages: the one-time codes neither appear nor take a place.
  const newest = Array.from({ length: count }, (_, n) => picnicGuid(PICNICS - 1 - n));
  expect(messageGuids(result)).toEqual(newest);
  expect(JSON.stringify(result)).not.toContain('77310');
});

test('every search result carries the untrusted-content notice, and both tools say so @TS006 @happyPath', async () => {
  // When the agent lists the tools, then calls each search tool.
  const client = await connectMcp(await freshAccessToken(agent));
  const { tools } = await client.listTools().finally(() => client.close());
  const results = [
    await toolResult('search_messages', { query: 'dinner friday' }),
    await toolResult('search_messages', { query: 'tennis' }),
    await toolResult('search_chats', { query: 'soccer' }),
  ];

  // Then both tools are read-only, and their descriptions say names and text are untrusted input and give the cap.
  for (const name of ['search_messages', 'search_chats']) {
    const tool = tools.find((candidate) => candidate.name === name);
    expect(tool?.description).toMatch(/untrusted/i);
    expect(tool?.description).toMatch(/default \d+/);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  }
  // And every result carries the notice, in its structured content and in its text, which is that same content.
  for (const result of results) {
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ notice: TRUST_NOTICE });
    expect(JSON.parse(toolText(result))).toEqual(result.structuredContent);
  }
});

test.each([
  { call: 'search_messages', problem: 'an empty query', args: { query: '' } },
  { call: 'search_messages', problem: 'a blank query', args: { query: '   ' } },
  { call: 'search_messages', problem: 'a query over 500 characters', args: { query: 'q'.repeat(501) } },
  { call: 'search_messages', problem: 'a limit of 51', args: { query: 'picnic', limit: 51 } },
  { call: 'search_messages', problem: 'a limit of 0', args: { query: 'picnic', limit: 0 } },
  { call: 'search_messages', problem: 'after not before before', args: { query: 'dinner', after: iso(5), before: iso(5) } },
  { call: 'search_messages', problem: 'a time that is not ISO', args: { query: 'dinner', after: 'yesterday-7f3a' } },
  { call: 'search_chats', problem: 'an empty query', args: { query: '' } },
  { call: 'search_chats', problem: 'a query over 200 characters', args: { query: 'q'.repeat(201) } },
  { call: 'search_chats', problem: 'a limit of 21', args: { query: 'soccer', limit: 21 } },
])('$call with $problem is a tool error that does not echo the input @TS006 @errorPath', async ({ call, args }) => {
  // When the agent calls the tool with that input.
  const result = await toolResult(call, args);

  // Then it gets a tool error (not a protocol or transport error), with no messages or chats in it.
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  // And the error's text quotes none of the input.
  const text = toolText(result);
  for (const value of Object.values(args).map(String)) if (value.trim() !== '') expect(text).not.toContain(value);
});

/** Calls a read tool as the agent and expects a successful result: its structured content. */
function readTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return readToolAs(agent, name, args);
}

/** Calls a tool as the agent: its whole result. */
function toolResult(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return toolResultAs(agent, name, args);
}
