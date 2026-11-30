// Stateless MCP endpoint (protocol 2026-07-28, with the SDK's stateless 2025-11-25 fallback).
// Each request gets a fresh server from the factory (scale-to-zero friendly). responseMode 'json' applies to
// 2026-07-28 exchanges; stateless 2025-11-25 replies are a one-message event stream that then closes.
// F002 serves only the identity tool; message tools arrive with the tRPC router (F003/F012).
import { createMcpHandler, McpServer, type CallToolResult, type McpRequestContext } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';

/** Express-mountable `(req, res, parsedBody)` handler; `req.auth` (from the bearer middleware) reaches tools. */
export const handleMcp = toNodeHandler(createMcpHandler(createServer, { responseMode: 'json', onerror: logMcpError }), {
  onerror: logMcpError,
});

function createServer(_ctx: McpRequestContext): McpServer {
  const server = new McpServer({ name: 'imessage-fire-bridge', version: '0.1.0' });

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description: 'Returns the bridge owner UID and the OAuth client this connection is signed in as.',
      annotations: { readOnlyHint: true },
    },
    async (ctx): Promise<CallToolResult> => {
      const auth = ctx.http?.authInfo;
      const result = {
        uid: auth?.extra?.['uid'] ?? null,
        clientId: auth?.clientId ?? null,
        accessTokenExpiresAt: auth?.expiresAt ? new Date(auth.expiresAt * 1000).toISOString() : null,
        serverTime: new Date().toISOString(),
      };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  return server;
}

function logMcpError(error: Error): void {
  console.error(`mcp error: ${error.message}`);
}
