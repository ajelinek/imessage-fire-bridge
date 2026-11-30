// Synthetic-message seed, search and wipe bench (search() needs the real Enterprise DB).
// Usage: tsx src/scripts/search-bench.ts [--env emulator|prod] [--count 100000] [--chunk 10000]
//        [--chats 50] [--reload (wipe, then seed)] [--search-only] [--wipe-only]
import { parseArgs } from 'node:util';
import { ownerSession, toEnv, type Api } from './lib.js';

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    count: { type: 'string', default: '100000' },
    chunk: { type: 'string', default: '10000' },
    chats: { type: 'string', default: '50' },
    reload: { type: 'boolean', default: false },
    'search-only': { type: 'boolean', default: false },
    'wipe-only': { type: 'boolean', default: false },
  },
});
const count = Number(values.count);
const chunk = Number(values.chunk);
const chats = Number(values.chats);
const { api } = await ownerSession(toEnv(values.env));

if (values.reload || values['wipe-only']) await wipe(api);
if (!values['wipe-only'] && !values['search-only']) await seed(api);
if (!values['wipe-only']) await searches(api);
process.exit(0);

async function seed(api: Api): Promise<void> {
  const startedAt = Date.now();
  for (let start = 0; start < count; start += chunk) {
    const result = await api.spike.seed.mutate({ start, count: Math.min(chunk, count - start), chats });
    console.log(`seed ${start}+${result.written} in ${result.ms}ms`);
  }
  console.log(`SEED total writes=${count} wall=${Date.now() - startedAt}ms`);
}

async function wipe(api: Api): Promise<void> {
  const startedAt = Date.now();
  let total = 0;
  for (;;) {
    const { deleted, ms } = await api.spike.wipe.mutate({ limit: chunk });
    if (deleted === 0) break;
    total += deleted;
    console.log(`wipe ${deleted} in ${ms}ms`);
  }
  console.log(`WIPE total deletes=${total} (plus ~${total} document reads to find them) wall=${Date.now() - startedAt}ms`);
}

async function searches(api: Api): Promise<void> {
  const known = count - 1;
  const knownChat = `chat-${known % chats}`;
  const cases = [
    { label: 'word, no chat filter', input: { q: 'pizza' } },
    { label: 'word, chat filter in search', input: { q: 'pizza', chatId: 'chat-3', filter: 'inSearch' as const } },
    { label: 'word, chat filter after search', input: { q: 'pizza', chatId: 'chat-3', filter: 'afterSearch' as const } },
    { label: `known tok${known} + chat filter in search`, input: { q: `tok${known}`, chatId: knownChat, filter: 'inSearch' as const }, expect: `msg-${known}` },
    { label: `known tok${known} + chat filter after search`, input: { q: `tok${known}`, chatId: knownChat, filter: 'afterSearch' as const }, expect: `msg-${known}` },
  ];
  for (const { label, input, expect } of cases) {
    try {
      const { ids, ms } = await api.search.query.query(input);
      const verdict = expect ? (ids.includes(expect) ? ' PASS known hit' : ' FAIL known hit missing') : '';
      console.log(`SEARCH ${label}: ${ids.length} results in ${ms}ms first=${ids.slice(0, 3).join(',')}${verdict}`);
    } catch (error) {
      console.log(`SEARCH ${label}: ERROR ${(error as Error).message}`);
    }
  }
}
