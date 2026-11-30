import { nodeHTTPRequestHandler } from '@trpc/server/adapters/node-http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { createOAuthMetadata, getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { getAuth } from 'firebase-admin/auth';
import { onRequest } from 'firebase-functions/https';
import { defineInt, defineSecret, defineString } from 'firebase-functions/params';
import { handleMcp } from './mcp.js';
import { BridgeOAuthProvider } from './oauth.js';
import { app as adminApp, appRouter, createContext, db, setAccessTokenVerifier } from './router.js';

const publicUrl = defineString('PUBLIC_URL', { description: 'Public base URL (the Hosting domain), e.g. https://<project>.web.app' });
const accessTokenTtl = defineInt('ACCESS_TOKEN_TTL_SECONDS', { default: 3600 });
const signingKey = defineSecret('OAUTH_SIGNING_KEY');

// Params and secrets only resolve at request time, so the app is built on the first request.
let server: Express | undefined;

export const api = onRequest(
  { region: 'us-central1', invoker: 'public', timeoutSeconds: 540, secrets: [signingKey] },
  (req, res) => {
    server ??= buildServer();
    server(req, res);
  },
);

function buildServer(): Express {
  const baseUrl = new URL(publicUrl.value());
  const mcpUrl = new URL('/mcp', baseUrl);
  const provider = new BridgeOAuthProvider(
    { baseUrl, signingKey: signingKey.value(), accessTokenTtlSeconds: accessTokenTtl.value() },
    db,
    adminApp,
  );
  setAccessTokenVerifier(provider);
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  const server = express();
  server.disable('x-powered-by');
  server.use(logRequest);

  // The SDK's metadata leaves out CIMD and client_secret_basic; serve it first so this route wins.
  server.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({
      ...createOAuthMetadata({ provider, issuerUrl: baseUrl }),
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
      client_id_metadata_document_supported: true,
    }),
  );
  server.post('/authorize-complete', express.json(), (req, res) => provider.completeAuthorization(req, res));
  server.use(['/token', '/revoke'], basicClientAuthToBody);
  // The SDK's limiter is per-instance memory, which means nothing on a scale-to-zero function.
  server.use(
    mcpAuthRouter({
      provider,
      issuerUrl: baseUrl,
      resourceServerUrl: mcpUrl,
      resourceName: 'iMessage Fire Bridge (F001 spike)',
      authorizationOptions: { rateLimit: false },
      tokenOptions: { rateLimit: false },
      clientRegistrationOptions: { rateLimit: false, clientSecretExpirySeconds: 0 },
    }),
  );

  server.post('/mcp', bearer, (req, res) => handleMcp(req, res));
  server.all('/mcp', (_req, res) => {
    res.set('Allow', 'POST').status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null });
  });

  // D02: the daemon trades its access token for a Firebase custom token for the outbox listener.
  server.post('/firebase-token', bearer, async (req, res) => {
    const uid = req.auth?.extra?.['uid'] as string;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ customToken: await getAuth(adminApp).createCustomToken(uid, { owner: true }) });
  });

  server.use('/trpc', (req, res) =>
    nodeHTTPRequestHandler({ router: appRouter, req, res, path: req.path.slice(1), createContext: () => createContext(req.headers.authorization) }),
  );
  server.use((_req, res) => {
    res.status(404).send('Not found');
  });
  return server;
}

// The SDK's token endpoint only reads client_secret_post; accept client_secret_basic too.
function basicClientAuthToBody(req: Request, _res: Response, next: NextFunction): void {
  const match = req.headers.authorization?.match(/^Basic (.+)$/i);
  if (match?.[1] && req.body && typeof req.body === 'object') {
    const decoded = Buffer.from(match[1], 'base64').toString();
    const split = decoded.indexOf(':');
    if (split > 0) {
      const body = req.body as Record<string, unknown>;
      body['client_id'] ??= decodeURIComponent(decoded.slice(0, split));
      body['client_secret'] ??= decodeURIComponent(decoded.slice(split + 1));
      console.log(`oauth client auth: client_secret_basic from client=${String(body['client_id'])}`);
    }
  }
  next();
}

// Spike evidence: which paths each client hits, and how long requests take (cold starts included).
function logRequest(req: Request, res: Response, next: NextFunction): void {
  const startedAt = Date.now();
  res.on('finish', () => {
    const agent = req.headers['user-agent'] ?? '-';
    const body = req.body as { method?: unknown; params?: { protocolVersion?: unknown } } | undefined;
    const rpc =
      req.originalUrl.startsWith('/mcp') && body && typeof body === 'object'
        ? ` rpc=${String(body.method)} mcp-protocol-version=${req.headers['mcp-protocol-version'] ?? '-'} init-version=${String(body.params?.protocolVersion ?? '-')}`
        : '';
    console.log(`http ${req.method} ${req.originalUrl.split('?')[0]} ${res.statusCode} ${Date.now() - startedAt}ms ua="${agent}"${rpc}`);
  });
  next();
}
