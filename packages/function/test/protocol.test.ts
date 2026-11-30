// F002 TSM003: current (2026-07-28) and older (2025-11-25) MCP clients reach the identity tool on their
// very first request, statelessly. A real SDK client runs each era while every HTTP exchange is recorded.
import { expect, test } from 'vitest';
import { connectAsOwner, connectMcp, EMULATOR_OWNER_UID, recordingFetch, type HttpExchange, type McpEra } from './support.js';

const REVISIONS: { revision: string; era: McpEra; openingMethod: string }[] = [
  { revision: '2026-07-28', era: 'modern', openingMethod: 'server/discover' },
  { revision: '2025-11-25', era: 'legacy', openingMethod: 'initialize' },
];

test.each(REVISIONS)(
  'a $revision client succeeds on its first request ($openingMethod) and calls the identity tool @TS005 @happyPath',
  async ({ era, openingMethod }) => {
    // Given: a client of this revision holding a valid owner access token.
    const { tokens } = await connectAsOwner();
    const recorder = recordingFetch();

    // When: it opens with its revision's first request, lists the tools and calls whoami twice.
    const client = await connectMcp(tokens.access_token, { era, fetch: recorder.fetch });
    const [opening] = recorder.exchanges;
    const { tools } = await client.listTools();
    const calls = [await client.callTool({ name: 'whoami', arguments: {} }), await client.callTool({ name: 'whoami', arguments: {} })];
    await client.close();

    // Then: the very first request is the opening one, and it succeeded.
    expect(opening?.body).toMatchObject({ method: openingMethod });
    expect(opening?.response?.status).toBe(200);
    expect(opening?.response?.body).toHaveProperty('result');
    expect(opening?.response?.body).not.toHaveProperty('error');
    // No JSON-RPC request in the whole exchange failed. A 2025-11-25 client also asks for a standalone
    // event stream (GET); a stateless server declines with 405, the spec's "no stream offered" answer.
    const [posts, nonPosts] = [recorder.exchanges.filter(isPost), recorder.exchanges.filter((exchange) => !isPost(exchange))];
    expect(posts.filter(failed)).toEqual([]);
    expect(nonPosts.filter(({ method, response }) => method !== 'GET' || response?.status !== 405)).toEqual([]);
    expect(tools.map(({ name }) => name)).toContain('whoami');
    expect(calls.map(({ structuredContent }) => structuredContent)).toMatchObject([{ uid: EMULATOR_OWNER_UID }, { uid: EMULATOR_OWNER_UID }]);
    // Both calls went over the wire, and no session identifier was given or sent.
    expect(recorder.exchanges.filter((exchange) => rpcMethod(exchange) === 'tools/call')).toHaveLength(2);
    expect(recorder.exchanges.flatMap(sessionIds)).toEqual([]);
  },
);

function isPost({ method }: HttpExchange): boolean {
  return method === 'POST';
}

function failed(exchange: HttpExchange): boolean {
  const status = exchange.response?.status ?? 0;
  return status < 200 || status >= 300 || hasError(exchange.response?.body);
}

function hasError(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'error' in body;
}

function rpcMethod({ body }: HttpExchange): unknown {
  return typeof body === 'object' && body !== null && 'method' in body ? body.method : undefined;
}

function sessionIds({ headers, response }: HttpExchange): string[] {
  return [headers.get('mcp-session-id'), response?.headers.get('mcp-session-id')].filter((id) => id !== null && id !== undefined);
}
