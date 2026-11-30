// F001: the function as its own OAuth 2.1 authorization server (D02 "OAuth facade").
// Codes and tokens are HS256 JWTs signed with OAUTH_SIGNING_KEY (Secret Manager). Registered DCR
// clients live in `oauthClients`; CIMD clients are fetched from their URL client_id on demand.
// Any Firebase user who signs in gets a code. The lock is the Auth project: client sign-up is disabled,
// so the only user is the owner, created in the console. Refresh re-checks that the user still exists
// and isn't disabled, so deleting or disabling the user cuts every client off within one access-token TTL.
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidGrantError, InvalidRequestError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  OAuthClientMetadataSchema,
  type OAuthClientInformationFull,
  type OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { App } from 'firebase-admin/app';
import { FIREBASE_CDN_VERSION, WEB_CONFIG } from './web-config.js';

export type OAuthConfig = {
  baseUrl: URL;
  signingKey: string;
  accessTokenTtlSeconds: number;
};

type TokenType = 'req' | 'code' | 'at' | 'rt';
type Claims = JWTPayload & { typ: TokenType; cid: string };
type PendingRequest = Claims & { ru: string; cc: string; st?: string; res: string };
type CodeClaims = PendingRequest & { sub: string };

const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_SECONDS = 10 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
const CIMD_FETCH_TIMEOUT_MS = 5_000;
const ALG = 'HS256';

export class BridgeOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;
  private readonly key: Uint8Array;
  private readonly mcpResource: string;
  private readonly audiences: string[];

  constructor(
    private readonly config: OAuthConfig,
    private readonly db: Firestore,
    private readonly app: App,
  ) {
    this.key = new TextEncoder().encode(config.signingKey);
    this.mcpResource = new URL('/mcp', config.baseUrl).href;
    // MCP clients ask for the /mcp resource; the daemon may ask for the base URL. Both are this server.
    this.audiences = [this.mcpResource, config.baseUrl.href, config.baseUrl.href.replace(/\/$/, '')];
    this.clientsStore = new FirestoreClientsStore(db);
  }

  /** Renders the sign-in page. The request parameters ride along as a signed, short-lived JWT. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.checkResource(params.resource?.href);
    const pending = await this.sign(
      { typ: 'req', cid: client.client_id, ru: params.redirectUri, cc: params.codeChallenge, st: params.state, res: resource },
      PENDING_TTL_SECONDS,
    );
    console.log(`oauth authorize: client=${client.client_id} name=${client.client_name ?? '-'} redirect=${params.redirectUri}`);
    res.status(200).type('html').send(authorizePage({ pending, clientName: client.client_name, redirectUri: params.redirectUri }));
  }

  /** POST /authorize-complete {pending, idToken}: issues the code. Returns where the page should go next. */
  async completeAuthorization(req: Request, res: Response): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body as { pending?: unknown; idToken?: unknown };
    if (typeof body.pending !== 'string' || typeof body.idToken !== 'string') {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    let pending: PendingRequest;
    try {
      pending = await this.verify<PendingRequest>(body.pending, 'req');
    } catch {
      res.status(400).json({ error: 'invalid_request', error_description: 'Sign-in request expired. Start again from the app.' });
      return;
    }
    let uid: string;
    try {
      // checkRevoked also rejects disabled users and tokens issued before a revocation.
      ({ uid } = await getAuth(this.app).verifyIdToken(body.idToken, true));
    } catch {
      res.status(401).json({ error: 'invalid_token' });
      return;
    }
    const { typ: _typ, iat: _iat, exp: _exp, iss: _iss, jti: _jti, ...request } = pending;
    const code = await this.sign({ ...request, typ: 'code', sub: uid, jti: randomUUID() }, CODE_TTL_SECONDS);
    console.log(`oauth code issued: client=${pending.cid}`);
    res.json({ owner: true, uid, redirect: redirectWith(pending.ru, { code, state: pending.st }) });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return (await this.verifyCode(client, authorizationCode)).cc;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = await this.verifyCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.ru) throw new InvalidGrantError('redirect_uri does not match');
    if (resource !== undefined && this.checkResource(resource.href) !== code.res) throw new InvalidGrantError('resource does not match');
    // Single use: the code's jti is claimed once. D02 says codes are not stored; this one write per
    // sign-in is the cheapest way to meet OAuth 2.1's single-use rule on a stateless function.
    try {
      await this.db.collection('oauthCodes').doc(code.jti!).create({ usedAt: FieldValue.serverTimestamp(), expireAt: Timestamp.fromMillis((code.exp! + 60) * 1000) });
    } catch {
      throw new InvalidGrantError('Authorization code already used');
    }
    console.log(`oauth token issued (code): client=${client.client_id}`);
    return this.issueTokens(code.sub, client.client_id, code.res);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    let claims: Claims & { sub: string; aud: string };
    try {
      claims = await this.verify(refreshToken, 'rt');
    } catch {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (claims.cid !== client.client_id) throw new InvalidGrantError('Refresh token was issued to another client');
    if (!(await this.userIsActive(claims.sub))) throw new InvalidGrantError('User no longer exists or is disabled');
    const audience = resource ? this.checkResource(resource.href) : claims.aud;
    console.log(`oauth token issued (refresh): client=${client.client_id}`);
    return this.issueTokens(claims.sub, client.client_id, audience);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let claims: Claims & { sub: string; aud: string; exp: number };
    try {
      claims = await this.verify(token, 'at');
    } catch (error) {
      throw new InvalidTokenError(error instanceof joseErrors.JWTExpired ? 'Token expired' : 'Invalid token');
    }
    return { token, clientId: claims.cid, scopes: [], expiresAt: claims.exp, resource: new URL(claims.aud), extra: { uid: claims.sub } };
  }

  private async userIsActive(uid: string): Promise<boolean> {
    try {
      return !(await getAuth(this.app).getUser(uid)).disabled;
    } catch {
      return false;
    }
  }

  private async issueTokens(uid: string, clientId: string, audience: string): Promise<OAuthTokens> {
    const ttl = this.config.accessTokenTtlSeconds;
    return {
      access_token: await this.sign({ typ: 'at', cid: clientId, sub: uid, aud: audience }, ttl),
      token_type: 'Bearer',
      expires_in: ttl,
      // Rotated on every refresh. The old one stays valid until it expires (no store to revoke it).
      refresh_token: await this.sign({ typ: 'rt', cid: clientId, sub: uid, aud: audience, jti: randomUUID() }, REFRESH_TTL_SECONDS),
    };
  }

  private async verifyCode(client: OAuthClientInformationFull, code: string): Promise<CodeClaims> {
    let claims: CodeClaims;
    try {
      claims = await this.verify<CodeClaims>(code, 'code');
    } catch {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    if (claims.cid !== client.client_id) throw new InvalidGrantError('Code was issued to another client');
    return claims;
  }

  private checkResource(resource: string | undefined): string {
    if (resource === undefined) return this.mcpResource;
    if (!this.audiences.includes(resource)) throw new InvalidRequestError(`Unknown resource ${resource}`);
    return resource;
  }

  private sign(claims: Record<string, unknown>, ttlSeconds: number): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG })
      .setIssuer(this.config.baseUrl.href)
      .setIssuedAt()
      .setExpirationTime(`${ttlSeconds}s`)
      .sign(this.key);
  }

  private async verify<T extends Claims>(token: string, typ: TokenType): Promise<T> {
    const { payload } = await jwtVerify(token, this.key, {
      algorithms: [ALG],
      issuer: this.config.baseUrl.href,
      ...(typ === 'at' || typ === 'rt' ? { audience: this.audiences } : {}),
    });
    if (payload['typ'] !== typ) throw new Error(`expected ${typ} token`);
    return payload as T;
  }
}

class FirestoreClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly db: Firestore) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const ref = this.ref(clientId);
    const snapshot = await ref.get();
    if (snapshot.get('revoked') === true) return undefined;
    if (isCimdClientId(clientId)) {
      const client = await fetchClientMetadataDocument(clientId);
      if (client) await ref.set({ clientId, via: 'cimd', clientName: client.client_name ?? null, lastSeenAt: FieldValue.serverTimestamp() }, { merge: true });
      return client;
    }
    return snapshot.exists ? (snapshot.get('client') as OAuthClientInformationFull) : undefined;
  }

  async registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): Promise<OAuthClientInformationFull> {
    const full = client as OAuthClientInformationFull;
    console.log(
      `oauth DCR: client=${full.client_id} name=${full.client_name ?? '-'} auth=${full.token_endpoint_auth_method ?? '(default)'} ` +
        `redirects=${full.redirect_uris.join(',')}`,
    );
    // JSON round trip drops undefined fields, which Firestore rejects. The secret is stored in the
    // clear here; the real function should store a hash.
    await this.ref(full.client_id).set({
      clientId: full.client_id,
      via: 'dcr',
      clientName: full.client_name ?? null,
      client: JSON.parse(JSON.stringify(full)),
      createdAt: FieldValue.serverTimestamp(),
    });
    return full;
  }

  private ref(clientId: string) {
    return this.db.collection('oauthClients').doc(createHash('sha256').update(clientId).digest('hex'));
  }
}

function isCimdClientId(clientId: string): boolean {
  return clientId.startsWith('https://');
}

/** SEP-991 Client ID Metadata Document: the client_id is an HTTPS URL serving the client's metadata. */
async function fetchClientMetadataDocument(clientId: string): Promise<OAuthClientInformationFull | undefined> {
  const url = new URL(clientId);
  if (url.protocol !== 'https:' || url.pathname === '/') return undefined;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!response.ok) {
      console.warn(`oauth CIMD fetch ${clientId}: HTTP ${response.status}`);
      return undefined;
    }
    const document = (await response.json()) as Record<string, unknown>;
    const parsed = OAuthClientMetadataSchema.safeParse(document);
    if (!parsed.success || document['client_id'] !== clientId) {
      console.warn(`oauth CIMD ${clientId}: invalid document (${parsed.success ? 'client_id mismatch' : parsed.error.message})`);
      return undefined;
    }
    console.log(`oauth CIMD: client=${clientId} name=${parsed.data.client_name ?? '-'} redirects=${parsed.data.redirect_uris.join(',')}`);
    // A CIMD client has no secret, so the SDK's client authentication treats it as public.
    return { ...parsed.data, client_id: clientId };
  } catch (error) {
    console.warn(`oauth CIMD fetch ${clientId} failed: ${String(error)}`);
    return undefined;
  }
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}

function authorizePage(input: { pending: string; clientName: string | undefined; redirectUri: string }): string {
  const cdn = `https://www.gstatic.com/firebasejs/${FIREBASE_CDN_VERSION}`;
  const authEmulator = process.env['FUNCTIONS_EMULATOR'] === 'true' ? process.env['FIREBASE_AUTH_EMULATOR_HOST'] : undefined;
  // Everything dynamic goes in as JSON and is set with textContent, so a client_name can't inject markup.
  const data = JSON.stringify({
    pending: input.pending,
    clientName: input.clientName ?? 'An unnamed app',
    redirectHost: new URL(input.redirectUri).host,
    config: WEB_CONFIG,
    authEmulator: authEmulator ? `http://${authEmulator}` : null,
  }).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to iMessage Fire Bridge</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1.2rem}#status{min-height:1.5em}</style>
</head><body>
<h1>iMessage Fire Bridge</h1>
<p><strong id="client"></strong> wants access to your messages. It will return to <code id="host"></code>.</p>
<p>Only the bridge owner can approve this.</p>
<button id="go">Sign in with Google</button>
<p id="status" role="status"></p>
<script type="module">
import { initializeApp } from '${cdn}/firebase-app.js';
import { connectAuthEmulator, getAuth, GoogleAuthProvider, signInWithPopup } from '${cdn}/firebase-auth.js';
const data = ${data};
const $ = (id) => document.getElementById(id);
$('client').textContent = data.clientName;
$('host').textContent = data.redirectHost;
const auth = getAuth(initializeApp(data.config));
if (data.authEmulator) connectAuthEmulator(auth, data.authEmulator, { disableWarnings: true });
$('go').onclick = async () => {
  $('go').disabled = true;
  $('status').textContent = 'Signing in…';
  try {
    const { user } = await signInWithPopup(auth, new GoogleAuthProvider());
    const response = await fetch('authorize-complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pending: data.pending, idToken: await user.getIdToken() }),
    });
    const result = await response.json();
    if (result.owner) {
      $('status').textContent = 'Approved. Returning to the app…';
      location.replace(result.redirect);
    } else {
      $('status').textContent = 'Sign-in failed: ' + (result.error_description || result.error);
    }
  } catch (error) {
    $('status').textContent = 'Sign-in failed: ' + error.message;
  } finally {
    $('go').disabled = false;
  }
};
</script></body></html>`;
}
