// The function as its own OAuth 2.1 authorization server; codes and tokens are HS256 JWTs signed with OAUTH_SIGNING_KEY.
// Only the pinned owner's Google sign-in gets a code; every token carries its client record's tokenVersion, so a revoke
// cuts an app off at once. Only the latest Mac-app sign-in holds base-URL access.
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { errors as joseErrors, jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthClientInformationFull, type OAuthTokens } from '@modelcontextprotocol/server';
import {
  InvalidGrantError,
  InvalidRequestError,
  type AuthorizationParams,
  type OAuthServerProvider,
} from '@modelcontextprotocol/server-legacy/auth';
import { FirebaseAuthError, getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue, GrpcStatus, type DocumentReference, type DocumentSnapshot, type Firestore, type Transaction } from 'firebase-admin/firestore';
import type { App } from 'firebase-admin/app';
import { clientRef, clientsCollection, expiresAt, FirestoreClientsStore, isCimdClientId, macAppPointerRef } from './oauth/clients.js';
import { CONSENT_PAGE_HEADERS, consentPage } from './oauth/consent-page.js';

export type OAuthConfig = {
  baseUrl: URL;
  signingKey: string;
  accessTokenTtlSeconds: number;
  /** The one Firebase UID that may sign in and hold tokens. */
  ownerUid: string;
};

type TokenType = 'req' | 'code' | 'at' | 'rt';
type Claims = JWTPayload & { typ: TokenType; cid: string };
type PendingRequest = Claims & { ru: string; cc: string; st?: string; res: string };
// `ver`: the client record's tokenVersion at issue (verify() requires it).
type CodeClaims = PendingRequest & { sub: string; jti: string; exp: number; ver: number };
type TokenClaims = Claims & { sub: string; aud: string; exp: number; ver: number };

const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_SECONDS = 10 * 60;
/** An app unused for this long is signed out and leaves the connected-apps list. */
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
// A used code's marker outlives the code by this long before the `expireAt` TTL policy deletes it.
const MARKER_GRACE_SECONDS = 60;
const ALG = 'HS256';
// A record with no tokenVersion was never revoked.
const FIRST_TOKEN_VERSION = 1;
const SIGNED_OUT_DESCRIPTION = 'The owner signed this app out of the bridge. Sign in again.';
const NOT_MAC_APP_DESCRIPTION = 'This app is not your Mac app. Sign in again from the Mac app.';
const NOT_OWNER_DESCRIPTION = "This token is not for the bridge's owner.";
// The only sign-in that approves a client: the owner's Google account (never the Mac app's custom-token session).
const OWNER_SIGN_IN_PROVIDER = 'google.com';

/** A token issued under any other version is refused. */
export function tokenVersionOf(record: DocumentSnapshot): number {
  const version = record.get('tokenVersion') as unknown;
  return typeof version === 'number' ? version : FIRST_TOKEN_VERSION;
}

export class BridgeOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: FirestoreClientsStore;
  private readonly key: Uint8Array;
  private readonly mcpResource: string;
  private readonly audiences: string[];
  // The base-URL audiences: only the Mac app's tokens are for these.
  private readonly baseUrlAudiences: string[];

  constructor(
    private readonly config: OAuthConfig,
    private readonly db: Firestore,
    private readonly app: App,
  ) {
    this.key = new TextEncoder().encode(config.signingKey);
    this.mcpResource = new URL('/mcp', config.baseUrl).href;
    // MCP clients ask for the /mcp resource; the daemon may ask for the base URL. Both are this server.
    this.baseUrlAudiences = [config.baseUrl.href, config.baseUrl.href.replace(/\/$/, '')];
    this.audiences = [this.mcpResource, ...this.baseUrlAudiences];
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
    const identityUrl = isCimdClientId(client.client_id, this.config.baseUrl) ? client.client_id : undefined;
    const page = consentPage({ pending, clientName: client.client_name, redirectUri: params.redirectUri, macApp: this.isBaseUrl(resource), identityUrl });
    res.status(200).set(CONSENT_PAGE_HEADERS).type('html').send(page);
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
    let decoded: DecodedIdToken;
    try {
      // checkRevoked also rejects disabled users and tokens issued before a revocation.
      decoded = await getAuth(this.app).verifyIdToken(body.idToken, true);
    } catch (error) {
      // A disabled account gets its own error so the consent page can say so; any other rejection is invalid_token.
      const disabled = error instanceof FirebaseAuthError && error.code === 'auth/user-disabled';
      res.status(401).json({ error: disabled ? 'account_disabled' : 'invalid_token' });
      return;
    }
    const { uid } = decoded;
    if (decoded.firebase.sign_in_provider !== OWNER_SIGN_IN_PROVIDER || uid !== this.config.ownerUid) {
      console.warn(`oauth sign-in refused: not the owner's Google sign-in (client=${pending.cid})`);
      res.status(403).json({ error: 'not_owner' });
      return;
    }
    const { typ: _typ, iat: _iat, exp: _exp, iss: _iss, jti: _jti, ...request } = pending;
    // The code carries the client's current version, so a revoke before its exchange refuses it.
    const ver = tokenVersionOf(await clientRef(this.db, pending.cid).get());
    const code = await this.sign({ ...request, typ: 'code', sub: uid, jti: randomUUID(), ver }, CODE_TTL_SECONDS);
    console.log(`oauth code issued: client=${pending.cid}`);
    // The SDK's metadata claims authorization_response_iss_parameter_supported, and it only appends `iss` to
    // redirects it sends itself; this one comes from the consent step, so `iss` is added here (RFC 9207).
    res.json({ owner: true, uid, redirect: redirectWith(pending.ru, { code, state: pending.st, iss: this.config.baseUrl.href }) });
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
    // Single use: one marker write per code meets OAuth 2.1's single-use rule on a stateless function. The same
    // transaction refuses a code issued before a revoke, approves the client, and for a base-URL code makes it the Mac app.
    const version = code.ver;
    const macApp = this.isBaseUrl(code.res);
    try {
      await this.db.runTransaction(async (transaction) => {
        const recordRef = clientRef(this.db, client.client_id);
        const previousMacApp = macApp ? await this.previousMacApp(transaction, recordRef) : undefined;
        const record = await transaction.get(recordRef);
        if (record.exists && tokenVersionOf(record) > version) throw new InvalidGrantError(SIGNED_OUT_DESCRIPTION);
        transaction.create(this.db.collection('oauthCodes').doc(code.jti), { usedAt: FieldValue.serverTimestamp(), expireAt: expiresAt(code.exp + MARKER_GRACE_SECONDS) });
        if (macApp) this.designateMacApp(transaction, recordRef, previousMacApp);
        transaction.set(record.ref, this.clientsStore.approvedClientRecord(client, version, macApp), { merge: true });
      });
    } catch (error) {
      // Only the marker's create conflict means a replay; other failures pass through (backend ones logged here).
      const errorCode = codeOf(error);
      if (errorCode === GrpcStatus.ALREADY_EXISTS) throw new InvalidGrantError('Authorization code already used');
      if (!(error instanceof InvalidGrantError)) console.warn(`oauth code exchange failed: client=${client.client_id} (${errorCode ?? 'error'})`);
      throw error;
    }
    console.log(`oauth token issued (code): client=${client.client_id}`);
    return this.issueTokens(code.sub, client.client_id, code.res, version);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    let claims: TokenClaims;
    try {
      claims = await this.verify(refreshToken, 'rt');
    } catch {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (claims.cid !== client.client_id) throw new InvalidGrantError('Refresh token was issued to another client');
    const refusal = await this.refusalOf(claims);
    if (refusal !== undefined) throw new InvalidGrantError(refusal);
    if (!(await this.userIsActive(claims.sub))) throw new InvalidGrantError('User no longer exists or is disabled');
    // A connector (/mcp) token must never become a base-URL token, the one /firebase-token accepts.
    if (resource !== undefined && this.checkResource(resource.href) !== claims.aud) throw new InvalidGrantError('resource does not match');
    await this.recordLastUse(client.client_id);
    console.log(`oauth token issued (refresh): client=${client.client_id}`);
    return this.issueTokens(claims.sub, client.client_id, claims.aud, claims.ver);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let claims: TokenClaims;
    try {
      claims = await this.verify(token, 'at');
    } catch (error) {
      // v2 requireBearerAuth answers OAuthError(InvalidToken) with 401 + WWW-Authenticate (anything else is a 500).
      throw new OAuthError(OAuthErrorCode.InvalidToken, error instanceof joseErrors.JWTExpired ? 'Token expired' : 'Invalid token');
    }
    // One record read per call: a revoked app's unexpired token stops working at once, and so does a signed-out Mac app's.
    const refusal = await this.refusalOf(claims);
    if (refusal !== undefined) throw new OAuthError(OAuthErrorCode.InvalidToken, refusal);
    // `ver` (the record's current version) lets /firebase-token bind its custom token to this record.
    return { token, clientId: claims.cid, scopes: [], expiresAt: claims.exp, resource: new URL(claims.aud), extra: { uid: claims.sub, ver: claims.ver } };
  }

  // Refuses a token not for the owner, whose record is gone or at another version, or a base-URL token not the Mac app's.
  private async refusalOf(claims: TokenClaims): Promise<string | undefined> {
    if (claims.sub !== this.config.ownerUid) return NOT_OWNER_DESCRIPTION;
    const record = await clientRef(this.db, claims.cid).get();
    if (!record.exists || tokenVersionOf(record) !== claims.ver) return SIGNED_OUT_DESCRIPTION;
    if (this.isBaseUrl(claims.aud) && record.get('macApp') !== true) return NOT_MAC_APP_DESCRIPTION;
    return undefined;
  }

  // The pointer is read first, so a concurrent designation makes one of the two transactions retry.
  private async previousMacApp(transaction: Transaction, recordRef: DocumentReference): Promise<DocumentReference | undefined> {
    const recordId: unknown = (await transaction.get(macAppPointerRef(this.db))).get('recordId');
    if (typeof recordId !== 'string' || recordId === recordRef.id) return undefined;
    const previous = await transaction.get(clientsCollection(this.db).doc(recordId));
    return previous.exists ? previous.ref : undefined;
  }

  // Runs after every read. This record's own macApp is set by approvedClientRecord.
  private designateMacApp(transaction: Transaction, recordRef: DocumentReference, previousMacApp: DocumentReference | undefined): void {
    if (previousMacApp !== undefined) transaction.update(previousMacApp, { macApp: FieldValue.delete() });
    transaction.set(macAppPointerRef(this.db), { recordId: recordRef.id, designatedAt: FieldValue.serverTimestamp() });
  }

  private isBaseUrl(audience: string): boolean {
    return this.baseUrlAudiences.includes(audience);
  }

  // An update, so a client with no record gets none (a refresh needs the record, so this only fails on a race).
  private async recordLastUse(clientId: string): Promise<void> {
    try {
      await clientRef(this.db, clientId).update({ lastUsedAt: FieldValue.serverTimestamp() });
    } catch (error) {
      console.warn(`oauth last use not recorded: client=${clientId} (${codeOf(error) ?? 'error'})`);
    }
  }

  private async userIsActive(uid: string): Promise<boolean> {
    try {
      return !(await getAuth(this.app).getUser(uid)).disabled;
    } catch {
      return false;
    }
  }

  private async issueTokens(uid: string, clientId: string, audience: string, version: number): Promise<OAuthTokens> {
    const ttl = this.config.accessTokenTtlSeconds;
    return {
      access_token: await this.sign({ typ: 'at', cid: clientId, sub: uid, aud: audience, ver: version }, ttl),
      token_type: 'Bearer',
      expires_in: ttl,
      // Rotated on every refresh. The old one stays valid until it expires or the app is revoked (no per-token store).
      refresh_token: await this.sign({ typ: 'rt', cid: clientId, sub: uid, aud: audience, ver: version, jti: randomUUID() }, REFRESH_TTL_SECONDS),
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
    // A code or token without a version predates revocation support (or is forged) and is refused.
    if (typ !== 'req' && typeof payload['ver'] !== 'number') throw new Error(`${typ} token has no version`);
    return payload as T;
  }
}

// For the logs: the error code only, never the message, which may quote data.
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}
