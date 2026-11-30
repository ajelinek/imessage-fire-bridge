// F001: stateless MCP endpoint. Each request gets a fresh server and transport (scale-to-zero friendly).
// Tools are thin adapters over the tRPC router, called in-process with the token's owner UID.
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { appRouter } from './router.js';

export async function handleMcp(req: Request, res: Response): Promise<void> {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

function createServer(): McpServer {
  const server = new McpServer({ name: 'imessage-fire-bridge-spike', version: '0.1.0' });

  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description: 'Returns the bridge owner UID and OAuth client this connection is signed in as. F001 spike tool.',
      annotations: { readOnlyHint: true },
    },
    async (extra) => {
      const auth = extra.authInfo;
      const result = {
        uid: auth?.extra?.['uid'] ?? null,
        clientId: auth?.clientId ?? null,
        accessTokenExpiresAt: auth?.expiresAt ? new Date(auth.expiresAt * 1000).toISOString() : null,
        serverTime: new Date().toISOString(),
      };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result };
    },
  );

  server.registerTool(
    'outbox_create',
    {
      title: 'Queue a test outbox item',
      description:
        'Writes a queued item to the outbox through the tRPC API. F001 spike tool: nothing is sent, because no daemon ' +
        'processes the outbox in the spike. Use a placeholder recipient.',
      inputSchema: { to: z.string().min(1).describe('Placeholder recipient'), text: z.string().min(1).describe('Message text') },
    },
    async ({ to, text }, extra) => {
      const uid = extra.authInfo?.extra?.['uid'];
      const caller = appRouter.createCaller({ uid: typeof uid === 'string' ? uid : null });
      const { id } = await caller.outbox.create({ to, text });
      return { content: [{ type: 'text', text: `Queued outbox item ${id}` }], structuredContent: { id } };
    },
  );

  return server;
}
