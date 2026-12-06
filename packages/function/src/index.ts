// The `api` function: Express wiring for OAuth discovery, the authorization server, the MCP endpoint and the
// Mac app's calls: the /firebase-token exchange, the connected-apps list and revoke, and the tRPC router (/trpc).
// Hosting rewrites the whole public domain here, so /.well-known/* sits at the domain root (D04 section 1).
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from '@modelcontextprotocol/express';
import { createOAuthMetadata, InvalidClientError, mcpAuthRouter, metadataHandler } from '@modelcontextprotocol/server-legacy/auth';
import { createExpressMiddleware } from '@trpc/server/adapters/express';
import { getAuth } from 'firebase-admin/auth';
import { onRequest } from 'firebase-functions/https';
import { defineInt, defineSecret, defineString } from 'firebase-functions/params';
import {
  API_VERSION,
  API_VERSION_HEADER,
  compareApiVersions,
  INCOMPATIBLE_API_VERSION_ERROR,
  INCOMPATIBLE_API_VERSION_STATUS,
} from './api-contract.js';
import { connectedApps, revokeConnectedApp } from './connected-apps.js';
import { app as adminApp, db } from './firebase.js';
import { handleMcp } from './mcp.js';
import { BridgeOAuthProvider } from './oauth.js';
import { clientRef, hashClientSecret, isClientRecordId } from './oauth/clients.js';
import { appRouter, contextOf, type Context } from './router.js';

const publicUrl = defineString('PUBLIC_URL', { description: 'Public base URL (the Hosting domain), e.g. https://<project>.web.app' });
const ownerUid = defineString('OWNER_UID', { description: "The bridge owner's Firebase UID: the only account that can sign in" });
const accessTokenTtl = defineInt('ACCESS_TOKEN_TTL_SECONDS', { default: 3600 });
const signingKey = defineSecret('OAUTH_SIGNING_KEY');
// A sync call carries up to 200 messages, about 1 MiB of JSON (F005): a /trpc body over 1,200 KiB is refused.
const TRPC_BODY_LIMIT_BYTES = 1_200 * 1_024;

// Params and secrets only resolve at request time, so the app is built on the first request.
let server: Express | undefined;

export const api = onRequest(
  // Runs as imessage-bridge@<project>.iam.gserviceaccount.com, which the deploy creates and grants (scripts/deploy.mjs).
  { region: 'us-central1', invoker: 'public', timeoutSeconds: 540, secrets: [signingKey], serviceAccount: 'imessage-bridge@' },
  (req, res) => {
    server ??= buildServer();
    server(req, res);
  },
);

function buildServer(): Express {
  const baseUrl = new URL(publicUrl.value());
  const mcpUrl = new URL('/mcp', baseUrl);
  const provider = new BridgeOAuthProvider(
    { baseUrl, signingKey: signingKey.value(), accessTokenTtlSeconds: accessTokenTtl.value(), ownerUid: ownerUid.value() },
    db,
    adminApp,
  );
  // v2 resource-server middleware: a verifier OAuthError(InvalidToken) becomes 401 + WWW-Authenticate. Only tokens
  // issued for /mcp open it, never the Mac app's base-URL tokens.
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl), expectedResource: mcpUrl });
  // The Mac app's tokens are for the base URL. A connector token (audience /mcp) never opens a Firestore link.
  const appBearer = requireBearerAuth({ verifier: provider, expectedResource: baseUrl });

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
  server.use(['/token', '/revoke'], basicClientAuthToBody, hashPresentedClientSecret);
  // Authorization server: the v1 auth router, kept in @modelcontextprotocol/server-legacy (v2 has none).
  // The SDK's limiter is per-instance memory, which means nothing on a scale-to-zero function.
  server.use(
    mcpAuthRouter({
      provider,
      issuerUrl: baseUrl,
      resourceServerUrl: mcpUrl,
      resourceName: 'iMessage Fire Bridge',
      authorizationOptions: { rateLimit: false },
      tokenOptions: { rateLimit: false },
      clientRegistrationOptions: { rateLimit: false, clientSecretExpirySeconds: 0 },
    }),
  );

  // Stateless: legacy GET/DELETE get 405 from the handler. Firebase has already parsed the JSON body.
  server.all('/mcp', bearer, (req, res) => void handleMcp(req, res, req.body));
  server.post('/firebase-token', noStore, express.json(), appBearer, mintFirebaseToken);
  server.get('/connected-apps', noStore, appBearer, listConnectedApps);
  server.post('/connected-apps/revoke', noStore, express.json(), appBearer, revokeApp);
  server.use('/trpc', noStore, trpcBodyLimit, express.json({ limit: TRPC_BODY_LIMIT_BYTES }), appBearer, trpcApiVersion, createExpressMiddleware({ router: appRouter, createContext }));
  server.use((_req, res) => {
    res.status(404).send('Not found');
  });
  return server;
}

// The Mac app's calls carry and mint tokens, so none of their answers is cached.
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  next();
}

// D02: the Mac app trades its access token for an owner-claim custom token for its token's UID, for its read-only
// outbox listener; app and ver bind it to this Mac app's record (firestore.rules). One API version is shared.
async function mintFirebaseToken(req: Request, res: Response): Promise<void> {
  if (!acceptsApiVersion(res, (req.body as { apiVersion?: unknown } | undefined)?.apiVersion)) return;
  const { uid, ver } = req.auth?.extra ?? {};
  const clientId = req.auth?.clientId;
  if (typeof uid !== 'string' || typeof ver !== 'number' || clientId === undefined) throw new Error('verified access token has no uid, version or client');
  const customToken = await getAuth(adminApp).createCustomToken(uid, { owner: true, app: clientRef(db, clientId).id, ver });
  console.log(`firebase token issued: client=${req.auth?.clientId ?? '-'}`);
  res.json({ customToken, apiVersion: API_VERSION });
}

// F004: the owner's connected apps for the Mac app's menu, the caller marked. apiVersion is a query parameter here.
async function listConnectedApps(req: Request, res: Response): Promise<void> {
  if (!acceptsApiVersion(res, integerText(req.query['apiVersion']))) return;
  const clientId = req.auth?.clientId;
  if (clientId === undefined) throw new Error('verified access token has no client id');
  res.json({ apiVersion: API_VERSION, apps: await connectedApps(db, clientId) });
}

// F004: the owner revokes a connected app from the Mac app's menu. apiVersion is a JSON body field, as at /firebase-token.
async function revokeApp(req: Request, res: Response): Promise<void> {
  const body = req.body as { apiVersion?: unknown; id?: unknown } | undefined;
  if (!acceptsApiVersion(res, body?.apiVersion)) return;
  const id = body?.id;
  if (typeof id !== 'string' || !isClientRecordId(id)) {
    res.status(400).json({ error: 'invalid_request', error_description: 'id must be a connected app id' });
    return;
  }
  const revoked = await revokeConnectedApp(db, id);
  if (revoked === undefined) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  console.log(`connected app revoked: client=${revoked.clientId ?? '-'} record=${id} by=${req.auth?.clientId ?? '-'}`);
  res.json({ revoked: id });
}

// The Functions framework has already read and parsed the body, so express.json's limit may never apply: a /trpc body
// over the limit, by the bytes read (rawBody) or else as declared, gets 413 before anything reads it, signed in or not.
function trpcBodyLimit(req: Request, res: Response, next: NextFunction): void {
  const bytes = (req as { rawBody?: Buffer }).rawBody?.length ?? Number(req.get('content-length') ?? 0);
  if (bytes <= TRPC_BODY_LIMIT_BYTES) return next();
  res.status(413).json({ error: 'invalid_request', error_description: `body must be at most ${TRPC_BODY_LIMIT_BYTES / 1_024} KiB` });
}

// A tRPC call carries the app's API version in a header, since its body is the procedure's input.
function trpcApiVersion(req: Request, res: Response, next: NextFunction): void {
  if (acceptsApiVersion(res, integerText(req.get(API_VERSION_HEADER)))) next();
}

// The procedures' context: the verified access token's owner UID and client (appBearer ran first, and admits only the
// Mac app's token, F009).
function createContext({ req }: { req: Request }): Context {
  return contextOf(req.auth, { macApp: true });
}

// A query parameter or header holding an integer, as that number; any other value is left as it is, for
// acceptsApiVersion to refuse.
function integerText(value: unknown): unknown {
  return typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
}

// The Mac app and the bridge must share one API version (D04): a non-integer gets 400, another version 409 naming
// the side to update and the bridge's version. Answers the refusal itself and returns false.
function acceptsApiVersion(res: Response, apiVersion: unknown): boolean {
  if (typeof apiVersion !== 'number' || !Number.isInteger(apiVersion)) {
    res.status(400).json({ error: 'invalid_request', error_description: 'apiVersion must be an integer' });
    return false;
  }
  const verdict = compareApiVersions(apiVersion, API_VERSION);
  if (verdict === 'compatible') return true;
  res.status(INCOMPATIBLE_API_VERSION_STATUS).json({ error: INCOMPATIBLE_API_VERSION_ERROR, update: verdict, apiVersion: API_VERSION });
  return false;
}

// The SDK's token endpoint only reads client_secret_post; accept client_secret_basic too.
function basicClientAuthToBody(req: Request, res: Response, next: NextFunction): void {
  const match = req.headers.authorization?.match(/^Basic (.+)$/i);
  if (!match?.[1] || !req.body || typeof req.body !== 'object') return next();
  const decoded = Buffer.from(match[1], 'base64').toString();
  const split = decoded.indexOf(':');
  if (split <= 0) return next();
  try {
    const clientId = decodeURIComponent(decoded.slice(0, split));
    const clientSecret = decodeURIComponent(decoded.slice(split + 1));
    const body = req.body as Record<string, unknown>;
    body['client_id'] ??= clientId;
    body['client_secret'] ??= clientSecret;
    console.log(`oauth client auth: client_secret_basic from client=${String(body['client_id'])}`);
  } catch {
    // A malformed %-sequence. The client authenticated in the Authorization header, so RFC 6749
    // section 5.2 wants 401 invalid_client with a matching challenge (the SDK would answer 400).
    res.status(401).set('WWW-Authenticate', 'Basic').json(new InvalidClientError('client credentials could not be decoded').toResponseObject());
    return;
  }
  next();
}

// A self-registered client's record holds only a hash of its secret, so the SDK compares hashes: the secret
// presented in the body (client_secret_post, or client_secret_basic moved there above) is hashed first.
function hashPresentedClientSecret(req: Request, _res: Response, next: NextFunction): void {
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body === 'object' && typeof body['client_secret'] === 'string') body['client_secret'] = hashClientSecret(body['client_secret']);
  next();
}

// Which paths each client hits, and how long requests take (cold starts included). Never logs tokens or bodies.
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
