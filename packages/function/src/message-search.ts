// F010's search: the one module that runs Firestore's Pipeline search() (D02/D04: a Preview API, kept here alone). It
// finds the owner's messages by their words (only a chat's, a sender's, or those sent in a time range, when asked),
// newest first, and the chats by name, most recently active first, in the read tools' shapes (message-reads.ts). A
// one-time code (isOtp) is never found: the engines filter it out before the cap, and the hits are checked again after.
// Production runs the pipeline engine; only the Functions emulator, which cannot run search(), runs the emulator engine.
// Nothing here logs: neither the query nor what it finds. An engine's failure propagates (the tool's generic error).
import { documentMatches, equal, equalAny, field, greaterThanOrEqual, lessThan } from '@google-cloud/firestore/pipelines';
import type { BooleanExpression, Pipeline, PipelineSnapshot } from '@google-cloud/firestore/pipelines';
import { Timestamp, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { db } from './firebase.js';
import { chatOf, messageOf, participantNames, storedHandleForms, type Chat, type Message, type StoredDocument } from './message-reads.js';
import { isFunctionsEmulator } from './oauth/clients.js';
import type { SearchChatsInput, SearchMessagesInput } from './router.js';

/** A message search hit: the message as read_thread gives it, and its chat, so the agent can open the thread. */
export type SearchHit = Message & { chat: Pick<Chat, 'chatGuid' | 'name' | 'isGroup'> };
/** How a search finds stored documents, at most the input's limit: messages newest first, chats most recently active first. */
export type SearchEngine = {
  messages(input: SearchMessagesInput): Promise<StoredDocument[]>;
  chats(input: SearchChatsInput): Promise<StoredDocument[]>;
};

// A filter on stored messages, as both engines apply it: a Pipeline condition, or a Core query's where.
type MessageFilter = { field: string } & ({ op: '==' | '>=' | '<'; value: unknown } | { op: 'in'; value: string[] });

/** The owner's messages with every word of the query that pass the input's filters, newest first, each with its chat. */
export async function searchMessages(input: SearchMessagesInput): Promise<{ messages: SearchHit[] }> {
  const found = (await searchEngine().messages(input)).filter(isNotOtp).slice(0, input.limit);
  const chats = await storedChats(found);
  return { messages: found.flatMap((message) => hitOf(message, chats)) };
}

/** The chats whose name matches the query, most recently active first. */
export async function searchChats(input: SearchChatsInput): Promise<{ chats: Chat[] }> {
  return { chats: (await searchEngine().chats(input)).slice(0, input.limit).map(chatOf) };
}

/** The engine a search runs on: the pipeline engine, unless the function runs under the Functions emulator. */
export function searchEngine(env: Readonly<Record<string, string | undefined>> = process.env): SearchEngine {
  return isFunctionsEmulator(env) ? emulatorEngine : pipelineEngine;
}

/** Production: Firestore's Pipeline search() over the full-text indexes on messages.text and chats.displayName. */
export const pipelineEngine: SearchEngine = {
  messages: async (input) => resultsOf(await messagesPipeline(input).execute()),
  chats: async ({ query, limit }) => {
    const pipeline = db.pipeline().collection('chats').search({ query: documentMatches(query), sort: field('lastMessageAt').descending(), limit });
    return resultsOf(await pipeline.execute());
  },
};

/**
 * The production message search: the messages matching the query, newest first, then each filter in its own where
 * stage after the search (the spike never confirmed in-search filter placement in production), then newest first
 * again (so the order never depends on where stages keeping the search's sort), then the cap.
 */
export function messagesPipeline(input: SearchMessagesInput): Pipeline {
  const newestFirst = field('sentAt').descending();
  const searched = db.pipeline().collection('messages').search({ query: documentMatches(input.query), sort: newestFirst });
  return filtersOf(input)
    .reduce((pipeline, filter) => pipeline.where(conditionOf(filter)), searched)
    .sort(newestFirst)
    .limit(input.limit);
}

// The message filters of a search: never a one-time code; only the chat, the sender (in any form their handle may be
// stored in) and the sent-time range (after inclusive, before exclusive) asked for.
function filtersOf({ chatGuid, person, after, before }: SearchMessagesInput): MessageFilter[] {
  return [
    { field: 'isOtp', op: '==', value: false },
    ...(chatGuid === undefined ? [] : [{ field: 'chatGuid', op: '==', value: chatGuid } as const]),
    ...(person === undefined ? [] : [{ field: 'senderHandle', op: 'in', value: storedHandleForms(person) } as const]),
    ...(after === undefined ? [] : [{ field: 'sentAt', op: '>=', value: Timestamp.fromDate(new Date(after)) } as const]),
    ...(before === undefined ? [] : [{ field: 'sentAt', op: '<', value: Timestamp.fromDate(new Date(before)) } as const]),
  ];
}

function conditionOf(filter: MessageFilter): BooleanExpression {
  if (filter.op === 'in') return equalAny(filter.field, filter.value);
  if (filter.op === '>=') return greaterThanOrEqual(filter.field, filter.value);
  return filter.op === '<' ? lessThan(filter.field, filter.value) : equal(filter.field, filter.value);
}

// A pipeline's results as stored documents (a collection's results always carry their document's id).
function resultsOf({ results }: PipelineSnapshot): StoredDocument[] {
  return results.map((result) => ({ id: result.id ?? '', data: () => result.data() }));
}

// EMULATOR ONLY (owner-directed mock; searchEngine selects it only when FUNCTIONS_EMULATOR is "true"): Core queries with
// the same filters and order, scanned page by page up to a bound, keeping the documents whose text has every query word
// (case-insensitive; a word is a run of letters or digits). Not a search index: just enough to test the tools against.
const EMULATOR_PAGE_SIZE = 200;
const EMULATOR_SCAN_LIMIT = 2_000;

export const emulatorEngine: SearchEngine = {
  messages: (input) => {
    const filtered = filtersOf(input).reduce<Query>((query, { field: path, op, value }) => query.where(path, op, value), db.collection('messages'));
    return scanForWords(filtered.orderBy('sentAt', 'desc'), 'text', input);
  },
  chats: (input) => scanForWords(db.collection('chats').orderBy('lastMessageAt', 'desc'), 'displayName', input),
};

async function scanForWords(query: Query, textField: string, { query: text, limit }: { query: string; limit: number }): Promise<StoredDocument[]> {
  const wanted = wordsOf(text);
  const matches: StoredDocument[] = [];
  let last: QueryDocumentSnapshot | undefined;
  for (let scanned = 0; matches.length < limit && scanned < EMULATOR_SCAN_LIMIT; scanned += EMULATOR_PAGE_SIZE) {
    const { docs } = await (last === undefined ? query : query.startAfter(last)).limit(EMULATOR_PAGE_SIZE).get();
    matches.push(...docs.filter((doc) => hasEveryWord(doc.get(textField), wanted)));
    last = docs.at(-1);
    if (docs.length < EMULATOR_PAGE_SIZE) break;
  }
  return matches.slice(0, limit);
}

function hasEveryWord(text: unknown, wanted: string[]): boolean {
  const words = new Set(wordsOf(text));
  return wanted.every((word) => words.has(word));
}

function wordsOf(text: unknown): string[] {
  return typeof text === 'string' ? (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) : [];
}

// Defense in depth: whatever an engine returns, a one-time code is never a hit.
function isNotOtp(message: StoredDocument): boolean {
  return message.data()?.['isOtp'] === false;
}

// The hits' chats, read in one call, by chatGuid.
async function storedChats(messages: StoredDocument[]): Promise<Map<string, Chat>> {
  const chatGuids = [...new Set(messages.map(chatGuidOf))];
  if (chatGuids.length === 0) return new Map();
  const snapshots = await db.getAll(...chatGuids.map((chatGuid) => db.collection('chats').doc(chatGuid)));
  return new Map(snapshots.filter((snapshot) => snapshot.exists).map((snapshot) => [snapshot.id, chatOf(snapshot)]));
}

// A message as a hit, its reactors named from its chat; none when its chat isn't stored (there is no thread to open).
function hitOf(message: StoredDocument, chats: Map<string, Chat>): SearchHit[] {
  const chat = chats.get(chatGuidOf(message));
  if (chat === undefined) return [];
  const { chatGuid, name, isGroup } = chat;
  return [{ ...messageOf(message, participantNames(chat)), chat: { chatGuid, name, isGroup } }];
}

function chatGuidOf(message: StoredDocument): string {
  return String(message.data()?.['chatGuid']);
}
