// Full-text search of messages and chats: the only module using Firestore's Pipeline search(), a Preview API.
// A one-time code is never returned (filtered in the engine and again after). Nothing here logs the query or results.
import { documentMatches, equal, equalAny, field, greaterThanOrEqual, lessThan } from '@google-cloud/firestore/pipelines';
import type { BooleanExpression, Pipeline, PipelineSnapshot } from '@google-cloud/firestore/pipelines';
import { Timestamp, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import type { PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { chatOf, hitsOf, isNotOtp, storedHandleForms, type Chat, type MessageHit, type StoredDocument } from './message-reads.js';
import { isFunctionsEmulator } from './oauth/clients.js';
import type { SearchChatsInput, SearchMessagesInput } from './router.js';
import { getOwnerSettings } from './settings.js';

/** region: the owner's default phone region, for a sender's number typed without a country code. */
export type MessageQuery = SearchMessagesInput & { region?: PhoneRegion };
/** At most the input's limit: messages newest first, chats most recently active first. */
export type SearchEngine = {
  messages(input: MessageQuery): Promise<StoredDocument[]>;
  chats(input: SearchChatsInput): Promise<StoredDocument[]>;
};

// Shared by both engines: a Pipeline condition, or a Core query's where.
type MessageFilter = { field: string } & ({ op: '==' | '>=' | '<'; value: unknown } | { op: 'in'; value: string[] });

export async function searchMessages(input: SearchMessagesInput): Promise<{ messages: MessageHit[] }> {
  // Defense in depth: whatever an engine returns, a one-time code is never a hit.
  // The owner's region is read only when a sender is named.
  const region = input.person === undefined ? undefined : (await getOwnerSettings()).defaultPhoneRegion;
  const found = (await searchEngine().messages({ ...input, region })).filter(isNotOtp).slice(0, input.limit);
  return { messages: await hitsOf(found) };
}

export async function searchChats(input: SearchChatsInput): Promise<{ chats: Chat[] }> {
  return { chats: (await searchEngine().chats(input)).slice(0, input.limit).map(chatOf) };
}

/** The pipeline engine, unless under the Functions emulator, which cannot run search(). */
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
 * Filters run as where stages after the search (in-search filter placement was never confirmed in production), then
 * it re-sorts so the order never depends on where stages keeping the search's sort.
 */
export function messagesPipeline(input: MessageQuery): Pipeline {
  const newestFirst = field('sentAt').descending();
  const searched = db.pipeline().collection('messages').search({ query: documentMatches(input.query), sort: newestFirst });
  return filtersOf(input)
    .reduce((pipeline, filter) => pipeline.where(conditionOf(filter)), searched)
    .sort(newestFirst)
    .limit(input.limit);
}

// Always excludes one-time codes; matches the sender in any stored handle form; after is inclusive, before exclusive.
function filtersOf({ chatGuid, person, after, before, region }: MessageQuery): MessageFilter[] {
  return [
    { field: 'isOtp', op: '==', value: false },
    ...(chatGuid === undefined ? [] : [{ field: 'chatGuid', op: '==', value: chatGuid } as const]),
    ...(person === undefined ? [] : [{ field: 'senderHandle', op: 'in', value: storedHandleForms(person, region) } as const]),
    ...(after === undefined ? [] : [{ field: 'sentAt', op: '>=', value: Timestamp.fromDate(new Date(after)) } as const]),
    ...(before === undefined ? [] : [{ field: 'sentAt', op: '<', value: Timestamp.fromDate(new Date(before)) } as const]),
  ];
}

function conditionOf(filter: MessageFilter): BooleanExpression {
  if (filter.op === 'in') return equalAny(filter.field, filter.value);
  if (filter.op === '>=') return greaterThanOrEqual(filter.field, filter.value);
  return filter.op === '<' ? lessThan(filter.field, filter.value) : equal(filter.field, filter.value);
}

// A collection pipeline's results always carry their document's id.
function resultsOf({ results }: PipelineSnapshot): StoredDocument[] {
  return results.map((result) => ({ id: result.id ?? '', data: () => result.data() }));
}

// EMULATOR ONLY: Core queries with the same filters and order, scanned up to a bound for documents containing every
// query word (case-insensitive). Not a search index: just enough to test the tools against.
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
