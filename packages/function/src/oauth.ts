// The function as its own OAuth 2.1 authorization server (D02 "OAuth facade"), built on
// @modelcontextprotocol/server-legacy/auth (v2 has no authorization-server helpers).
// Codes and tokens are HS256 JWTs signed with OAUTH_SIGNING_KEY (Secret Manager). Registered DCR
// clients live in `oauthClients`; CIMD clients are fetched from their URL client_id on demand.
// Any Firebase user who signs in gets a code. The lock is the Auth project: client sign-up is disabled,
// so the only user is the owner, created in the console. Refresh re-checks that the user still exists
// and isn't disabled, so deleting or disabling the user cuts every client off within one access-token TTL.
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import {
  OAuthError,
  OAuthErrorCode,
  specTypeSchemas,
  type AuthInfo,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthTokens,
} from '@modelcontextprotocol/server';
import {
  InvalidGrantError,
  InvalidRequestError,
  type AuthorizationParams,
  type OAuthRegisteredClientsStore,
  type OAuthServerProvider,
} from '@modelcontextprotocol/server-legacy/auth';
import { FirebaseAuthError, getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import type { App } from 'firebase-admin/app';
import { CONSENT_PAGE_HEADERS, consentPage } from './oauth/consent-page.js';

export type OAuthConfig = {
  baseUrl: URL;
  signingKey: string;
  accessTokenTtlSeconds: number;
};

type TokenType = 'req' | 'code' | 'at' | 'rt';
type Claims = JWTPayload & { typ: TokenType; cid: string };
type PendingRequest = Claims & { ru: string; cc: string; st?: string; res: string };
type CodeClaims = PendingRequest & { sub: string; jti: string; exp: number };
type Env = Readonly<Record<string, string | undefined>>;

const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_SECONDS = 10 * 60;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
// A self-registration that never completes a sign-in is deleted by Firestore TTL on `expireAt` after this
// long (scripts/deploy-policies.mjs); the first code exchange clears it. A used code's marker outlives the
// code by MARKER_GRACE_SECONDS under the same TTL policy.
const REGISTRATION_TTL_SECONDS = 24 * 60 * 60;
const MARKER_GRACE_SECONDS = 60;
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
    this.clientsStore = new FirestoreClientsStore(db, config.baseUrl);
  }

  /** Renders the consent page. The request parameters ride along as a signed, short-lived JWT. */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.checkResource(params.resource?.href);
    const pending = await this.sign(
      { typ: 'req', cid: client.client_id, ru: params.redirectUri, cc: params.codeChallenge, st: params.state, res: resource },
      PENDING_TTL_SECONDS,
    );
    console.log(`oauth authorize: client=${client.client_id} name=${client.client_name ?? '-'} redirect=${params.redirectUri}`);
    res.status(200).set(CONSENT_PAGE_HEADERS).type('html').send(consentPage({ pending, clientName: client.client_name, redirectUri: params.redirectUri }));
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
    } catch (error) {
      // A disabled account gets its own error so the consent page can say so; any other rejection is invalid_token.
      const disabled = error instanceof FirebaseAuthError && error.code === 'auth/user-disabled';
      res.status(401).json({ error: disabled ? 'account_disabled' : 'invalid_token' });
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

  // One rest parameter typed from the SDK interface keeps its five-argument signature.
  async exchangeAuthorizationCode(...args: Parameters<OAuthServerProvider['exchangeAuthorizationCode']>): Promise<OAuthTokens> {
    const [client, authorizationCode, , redirectUri, resource] = args;
    const code = await this.verifyCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.ru) throw new InvalidGrantError('redirect_uri does not match');
    if (resource !== undefined && this.checkResource(resource.href) !== code.res) throw new InvalidGrantError('resource does not match');
    // Single use: the code's jti is claimed once. D02 says codes are not stored; this one write per
    // sign-in is the cheapest way to meet OAuth 2.1's single-use rule on a stateless function.
    // The same commit keeps the client: a used registration no longer expires (a merge, so it is
    // idempotent and never fails on a CIMD client's record). A client past expireAt that TTL hasn't
    // deleted yet still works.
    const batch = this.db.batch();
    batch.create(this.db.collection('oauthCodes').doc(code.jti), { usedAt: FieldValue.serverTimestamp(), expireAt: expiresAt(code.exp + MARKER_GRACE_SECONDS) });
    batch.set(clientRef(this.db, client.client_id), { expireAt: FieldValue.delete() }, { merge: true });
    try {
      await batch.commit();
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
      // v2 requireBearerAuth answers OAuthError(InvalidToken) with 401 + WWW-Authenticate (anything else is a 500).
      throw new OAuthError(OAuthErrorCode.InvalidToken, error instanceof joseErrors.JWTExpired ? 'Token expired' : 'Invalid token');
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
  constructor(
    private readonly db: Firestore,
    private readonly baseUrl: URL,
  ) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const ref = clientRef(this.db, clientId);
    const snapshot = await ref.get();
    if (snapshot.get('revoked') === true) return undefined;
    if (isCimdClientId(clientId, this.baseUrl)) {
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
    // clear for now; hashing is a follow-up.
    await clientRef(this.db, full.client_id).set({
      clientId: full.client_id,
      via: 'dcr',
      clientName: full.client_name ?? null,
      client: JSON.parse(JSON.stringify(full)),
      createdAt: FieldValue.serverTimestamp(),
      expireAt: expiresAt(Date.now() / 1000 + REGISTRATION_TTL_SECONDS),
    });
    return full;
  }
}

/** A client's `oauthClients` record, keyed by a hash of its client_id (CIMD ids are URLs). */
function clientRef(db: Firestore, clientId: string) {
  return db.collection('oauthClients').doc(createHash('sha256').update(clientId).digest('hex'));
}

function expiresAt(epochSeconds: number): Timestamp {
  return Timestamp.fromMillis(epochSeconds * 1000);
}

/**
 * Whether a client_id is a published identity URL (CIMD). Only https URLs, except under the Functions
 * emulator, where an http URL on exactly the bridge's own public origin (the Hosting emulator) also counts.
 */
export function isCimdClientId(clientId: string, baseUrl: URL, env: Env = process.env): boolean {
  if (clientId.startsWith('https://')) return true;
  return env['FUNCTIONS_EMULATOR'] === 'true' && URL.parse(clientId)?.origin === baseUrl.origin;
}

/** SEP-991 Client ID Metadata Document: the client_id is a URL (see isCimdClientId) serving the client's metadata. */
async function fetchClientMetadataDocument(clientId: string): Promise<OAuthClientInformationFull | undefined> {
  const url = URL.parse(clientId);
  if (!url || url.pathname === '/') return undefined;
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (!response.ok) {
      console.warn(`oauth CIMD fetch ${clientId}: HTTP ${response.status}`);
      return undefined;
    }
    const document = (await response.json()) as Record<string, unknown>;
    const parsed = specTypeSchemas.OAuthClientMetadata['~standard'].validate(document);
    if (parsed.issues || document['client_id'] !== clientId) {
      console.warn(`oauth CIMD ${clientId}: invalid document (${parsed.issues ? parsed.issues.map((issue) => issue.message).join('; ') : 'client_id mismatch'})`);
      return undefined;
    }
    const metadata = parsed.value as OAuthClientMetadata;
    console.log(`oauth CIMD: client=${clientId} name=${metadata.client_name ?? '-'} redirects=${metadata.redirect_uris.join(',')}`);
    // A CIMD client has no secret, so the SDK's client authentication treats it as public.
    return { ...metadata, client_id: clientId };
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
