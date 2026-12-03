// F009: an MCP agent lists the owner's recent chats, finds the chats a person is in, and reads a whole thread, from the
// cloud copy only (no Mac is involved in these tests). TS001-TS002: chats, most recent first, by person, page by page.
// TS003-TS004: a thread in order with names, reactions, edits, unsends and replies, one-time codes left out. TS005: every
// result carries the untrusted-content notice. TS006: a bad call is a tool error that never echoes its input.
import { afterAll, beforeAll, expect, test } from 'vitest';
import { UNTRUSTED_NOTICE } from '../src/mcp.js';
import {
  callToolResult,
  collectionDocuments,
  connectAsOwner,
  connectMcp,
  type Connection,
  deleteDocuments,
  type FirestoreFields,
  freshAccessToken,
  type ToolResult,
  writeFirestoreDocument,
} from './support.js';

type Plain = string | number | boolean | null | Date | Plain[] | { [field: string]: Plain };

const JANE = '+15551234567';
const BOB = 'bob@example.com';
const DM_JANE = `iMessage;-;${JANE}`;
const GROUP = 'iMessage;+;chat-soccer';
const DM_BOB = `iMessage;-;${BOB}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 20, 9, minute));
const iso = (minute: number) => at(minute).toISOString();

const CHATS: Record<string, { [field: string]: Plain }> = {
  [DM_JANE]: { service: 'iMessage', isGroup: false, displayName: 'Jane Doe', participants: [{ handle: JANE, name: 'Jane Doe' }], lastMessageAt: at(50) },
  [GROUP]: {
    service: 'iMessage',
    isGroup: true,
    displayName: 'Soccer',
    participants: [
      { handle: JANE, name: 'Jane Doe' },
      { handle: BOB, name: 'Bob Smith' },
    ],
    lastMessageAt: at(40),
  },
  [DM_BOB]: { service: 'SMS', isGroup: false, displayName: null, participants: [{ handle: BOB, name: null }], lastMessageAt: at(30) },
};
const FROM_JANE = { isFromMe: false, senderHandle: JANE, senderName: 'Jane Doe' };
const FROM_BOB = { isFromMe: false, senderHandle: BOB, senderName: 'Bob Smith' };
const FROM_ME = { isFromMe: true, senderHandle: null, senderName: null };
// The group's thread, oldest first, with a one-time code among them; and one message of another chat.
const MESSAGES: Record<string, { [field: string]: Plain }> = {
  'm1-question': {
    ...FROM_JANE,
    chatGuid: GROUP,
    text: "Who's in for Saturday?",
    sentAt: at(1),
    reactions: [
      { from: 'me', type: 'like', at: at(2) },
      { from: BOB, type: 'emoji', emoji: '⚽', at: at(3) },
    ],
  },
  'm2-reply': { ...FROM_ME, chatGuid: GROUP, text: 'Me! Bring the ball?', sentAt: at(4), replyToGuid: 'm1-question' },
  'm3-code': { ...FROM_BOB, chatGuid: GROUP, text: 'Your code is 482913', sentAt: at(5), isOtp: true },
  'm4-edited': { ...FROM_BOB, chatGuid: GROUP, text: 'See you at 10', sentAt: at(6), editedAt: at(7) },
  'm5-unsent': { ...FROM_JANE, chatGuid: GROUP, text: null, sentAt: at(8), retractedAt: at(9) },
  'm6-photo': {
    ...FROM_BOB,
    chatGuid: GROUP,
    text: '[Attachment] A dog with a ball',
    sentAt: at(10),
    attachments: [{ guid: 'at-1', name: 'IMG_0001.jpg', mimeType: 'image/jpeg', caption: 'A dog with a ball' }],
  },
  'm7-elsewhere': { ...FROM_JANE, chatGuid: DM_JANE, text: 'Call me', sentAt: at(50) },
};
const GROUP_CHAT = {
  chatGuid: GROUP,
  name: 'Soccer',
  isGroup: true,
  service: 'iMessage',
  participants: [
    { handle: JANE, name: 'Jane Doe' },
    { handle: BOB, name: 'Bob Smith' },
  ],
  lastMessageAt: iso(40),
};
const ME = { handle: null, name: null, isMe: true };
const JANE_PERSON = { handle: JANE, name: 'Jane Doe', isMe: false };
const BOB_PERSON = { handle: BOB, name: 'Bob Smith', isMe: false };
const THREAD = [
  {
    messageGuid: 'm1-question',
    sentAt: iso(1),
    service: 'iMessage',
    from: JANE_PERSON,
    text: "Who's in for Saturday?",
    edited: null,
    unsent: false,
    replyToGuid: null,
    reactions: [
      { from: ME, type: 'like', at: iso(2) },
      { from: BOB_PERSON, type: 'emoji', emoji: '⚽', at: iso(3) },
    ],
  },
  { messageGuid: 'm2-reply', sentAt: iso(4), service: 'iMessage', from: ME, text: 'Me! Bring the ball?', edited: null, unsent: false, replyToGuid: 'm1-question', reactions: [] },
  { messageGuid: 'm4-edited', sentAt: iso(6), service: 'iMessage', from: BOB_PERSON, text: 'See you at 10', edited: iso(7), unsent: false, replyToGuid: null, reactions: [] },
  { messageGuid: 'm5-unsent', sentAt: iso(8), service: 'iMessage', from: JANE_PERSON, text: null, edited: null, unsent: true, replyToGuid: null, reactions: [] },
  {
    messageGuid: 'm6-photo',
    sentAt: iso(10),
    service: 'iMessage',
    from: BOB_PERSON,
    text: '[Attachment] A dog with a ball',
    edited: null,
    unsent: false,
    replyToGuid: null,
    reactions: [],
    attachments: [{ name: 'IMG_0001.jpg', mimeType: 'image/jpeg' }],
  },
];

let agent: Connection;

beforeAll(async () => {
  await clearCloudCopy();
  for (const [chatGuid, chat] of Object.entries(CHATS)) {
    await writeFirestoreDocument(`chats/${encodeURIComponent(chatGuid)}`, restFields({ ...chat, participantHandles: handlesOf(chat) }));
  }
  for (const [messageGuid, message] of Object.entries(MESSAGES)) {
    const stored = { service: 'iMessage', isOtp: false, editedAt: null, retractedAt: null, replyToGuid: null, error: 0, ...message };
    await writeFirestoreDocument(`messages/${encodeURIComponent(messageGuid)}`, restFields(stored));
  }
  // An MCP agent signed in as the owner, for the /mcp resource.
  agent = await connectAsOwner();
});

afterAll(clearCloudCopy);

test('list_chats lists the chats most recent first, with names, group flag and participants, page by page @TS001 @happyPath', async () => {
  // Given the cloud copy holds a one-to-one chat with Jane (latest), the soccer group, then an SMS chat with Bob.
  // When the agent lists the chats.
  const all = await readTool('list_chats', {});

  // Then they come most recent first, each with its name, group flag, service, participants' names and last message time.
  expect(chatGuids(all)).toEqual([DM_JANE, GROUP, DM_BOB]);
  expect(all['chats']).toEqual([
    { chatGuid: DM_JANE, name: 'Jane Doe', isGroup: false, service: 'iMessage', participants: [{ handle: JANE, name: 'Jane Doe' }], lastMessageAt: iso(50) },
    GROUP_CHAT,
    { chatGuid: DM_BOB, name: null, isGroup: false, service: 'SMS', participants: [{ handle: BOB, name: null }], lastMessageAt: iso(30) },
  ]);
  expect(all['nextBefore']).toBeNull();

  // And two at a time: the first page is full and points to the next, which holds the last chat and ends.
  const first = await readTool('list_chats', { limit: 2 });
  expect(chatGuids(first)).toEqual([DM_JANE, GROUP]);
  expect(first['nextBefore']).toBe(GROUP);
  const second = await readTool('list_chats', { limit: 2, before: first['nextBefore'] });
  expect(chatGuids(second)).toEqual([DM_BOB]);
  expect(second['nextBefore']).toBeNull();
});

test.each([
  { person: '(555) 123-4567', chats: [DM_JANE, GROUP] },
  { person: '5551234567', chats: [DM_JANE, GROUP] },
  { person: '+1 555 123 4567', chats: [DM_JANE, GROUP] },
  { person: JANE, chats: [DM_JANE, GROUP] },
  { person: 'Bob@Example.COM', chats: [GROUP, DM_BOB] },
  { person: '+15550000000', chats: [] },
])('list_chats for the person "$person" lists only the chats they are in, most recent first @TS002 @happyPath', async ({ person, chats }) => {
  // When the agent lists the chats of a person, written in a common form of their phone number or email.
  const result = await readTool('list_chats', { person });

  // Then only the chats that person is in come back, most recent first (none for someone in no chat).
  expect(chatGuids(result)).toEqual(chats);
  expect(result['nextBefore']).toBeNull();
});

test('read_thread reads a whole thread in order, with names, reactions, edits, unsends and replies @TS003 @happyPath', async () => {
  // When the agent reads the soccer group's thread.
  const thread = await readTool('read_thread', { chatGuid: GROUP });

  // Then it gets the chat and its messages oldest first: each sender's name (the owner as "me"), reactions with who
  // reacted, an edit's text and time, an unsent message with no text, an inline reply's target and attachments' names.
  expect(thread['chat']).toEqual(GROUP_CHAT);
  expect(thread['messages']).toEqual(THREAD);
  expect(thread['nextBefore']).toBeNull();
});

test('read_thread pages back through a thread, and one-time codes never appear nor take a place on a page @TS003 @TS004 @happyPath', async () => {
  // When the agent reads the group's thread two messages at a time, from the newest back.
  const pages = [await readTool('read_thread', { chatGuid: GROUP, limit: 2 })];
  while (pages.at(-1)?.['nextBefore']) pages.push(await readTool('read_thread', { chatGuid: GROUP, limit: 2, before: pages.at(-1)?.['nextBefore'] }));

  // Then each page is in order and points to the one before it from its oldest message; the code sitting between the
  // second page's messages is left out, and that page is still full.
  expect(pages.map(messageGuids)).toEqual([['m5-unsent', 'm6-photo'], ['m2-reply', 'm4-edited'], ['m1-question']]);
  expect(pages.map((page) => page['nextBefore'])).toEqual(['m5-unsent', 'm2-reply', null]);
  // And the one-time code is nowhere in any result.
  expect(JSON.stringify(pages)).not.toContain('482913');
});

test('every list_chats and read_thread result carries the untrusted-content notice, and both tools say so @TS005 @happyPath', async () => {
  // When the agent lists the tools, then calls each read tool.
  const client = await connectMcp(await freshAccessToken(agent));
  const { tools } = await client.listTools().finally(() => client.close());
  const results = [await toolResult('list_chats', {}), await toolResult('list_chats', { person: BOB }), await toolResult('read_thread', { chatGuid: GROUP })];

  // Then both tools' descriptions say message text, names and chat names are untrusted input.
  for (const name of ['list_chats', 'read_thread']) {
    const tool = tools.find((candidate) => candidate.name === name);
    expect(tool?.description).toMatch(/untrusted/i);
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  }
  // And every result carries the notice, in its structured content and in its text, which is that same content.
  for (const result of results) {
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ notice: UNTRUSTED_NOTICE });
    expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
  }
});

test.each([
  { call: 'read_thread', problem: 'an unknown chat', args: { chatGuid: 'iMessage;-;+15559990000' } },
  { call: 'read_thread', problem: 'an unknown message to page from', args: { chatGuid: GROUP, before: 'no-such-message-7f3a' } },
  { call: 'read_thread', problem: "another chat's message to page from", args: { chatGuid: GROUP, before: 'm7-elsewhere' } },
  { call: 'read_thread', problem: 'a one-time code to page from', args: { chatGuid: GROUP, before: 'm3-code' } },
  { call: 'read_thread', problem: 'a page of 0', args: { chatGuid: GROUP, limit: 0 } },
  { call: 'read_thread', problem: 'a page of 101', args: { chatGuid: GROUP, limit: 101 } },
  { call: 'list_chats', problem: 'an unknown chat to page from', args: { before: 'iMessage;+;chat-gone-5e1d' } },
  { call: 'list_chats', problem: 'a page of 51', args: { limit: 51 } },
])('$call with $problem is a tool error that does not echo the input @TS006 @errorPath', async ({ call, args }) => {
  // When the agent calls the tool with that input.
  const result = await toolResult(call, args);

  // Then it gets a tool error (not a protocol or transport error), with no thread or chat in it.
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  // And the error's text quotes none of the input.
  const text = textOf(result);
  for (const value of Object.values(args)) expect(text).not.toContain(String(value));
});

/** Calls a read tool as the agent and expects a successful result: its structured content. */
async function readTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await toolResult(name, args);
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

/** Calls a tool as the agent, with a fresh access token (the emulator's expire within seconds). */
async function toolResult(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return callToolResult(await freshAccessToken(agent), name, args);
}

function textOf(result: ToolResult): string {
  const [first] = result.content as { type: string; text?: string }[];
  expect(first?.type).toBe('text');
  return first?.text ?? '';
}

function chatGuids(result: Record<string, unknown>): string[] {
  return (result['chats'] as { chatGuid: string }[]).map(({ chatGuid }) => chatGuid);
}

function messageGuids(result: Record<string, unknown>): string[] {
  return (result['messages'] as { messageGuid: string }[]).map(({ messageGuid }) => messageGuid);
}

function handlesOf(chat: { [field: string]: Plain }): string[] {
  return (chat['participants'] as { handle: string }[]).map(({ handle }) => handle);
}

/** Deletes every message, then every chat, in the cloud copy. */
async function clearCloudCopy(): Promise<void> {
  await deleteDocuments([...(await collectionDocuments('messages')), ...(await collectionDocuments('chats'))]);
}

/** These plain fields as Firestore REST field values. */
function restFields(fields: { [field: string]: Plain }): FirestoreFields {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, restValue(value)]));
}

function restValue(value: Plain): unknown {
  if (value === null) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(restValue) } };
  if (typeof value === 'object') return { mapValue: { fields: restFields(value) } };
  if (typeof value === 'number') return { integerValue: String(value) };
  return typeof value === 'string' ? { stringValue: value } : { booleanValue: value };
}
