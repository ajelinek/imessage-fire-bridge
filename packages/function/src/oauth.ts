// The function as its own OAuth 2.1 authorization server (D02 "OAuth facade"), built on
// @modelcontextprotocol/server-legacy/auth (v2 has no authorization-server helpers).
// Codes and tokens are HS256 JWTs signed with OAUTH_SIGNING_KEY (Secret Manager). Clients (DCR
// registrations and CIMD published identities) are kept by oauth/clients.ts.
// The owner is pinned (OWNER_UID): only that user's Google sign-in gets a code, and a refresh or access token for any
// other UID is refused. Refresh re-checks that the owner still exists and isn't disabled, so deleting or disabling the
// account cuts every client off within one access-token TTL.
// Revoking a connected app (F004) bumps its record's tokenVersion: every code, access and refresh token carries the
// version it was issued under, and each use reads the record, so a revoked app is cut off at once. Only a fresh
// consent-page sign-in, whose code carries the current version, brings it back.
// F009 closes D04 advisory A4: only one client, the Mac app, holds base-URL access. A code exchange for the base-URL
// audience designates its client the Mac app (macApp on its record, named by the oauthMeta/macApp pointer) and clears the
// previous Mac app's, in the same transaction, so the latest Mac-app sign-in wins; a base-URL token or refresh of any other client is refused, read from
// the same record read as the version check. A /mcp sign-in neither sets nor clears macApp.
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
// `ver`: the client record's tokenVersion a code, access or refresh token was issued under (verify() requires it).
type CodeClaims = PendingRequest & { sub: string; jti: string; exp: number; ver: number };
type TokenClaims = Claims & { sub: string; aud: string; exp: number; ver: number };

const CODE_TTL_SECONDS = 5 * 60;
const PENDING_TTL_SECONDS = 10 * 60;
/** A refresh token's lifetime: an app unused for this long is signed out, and leaves the connected-apps list. */
export const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;
// A used code's marker outlives the code by this long under the `expireAt` TTL policy
// (scripts/deploy-policies.mjs) that also deletes unused self-registrations (oauth/clients.ts).
const MARKER_GRACE_SECONDS = 60;
const ALG = 'HS256';
// The version of a record that has no tokenVersion (never revoked).
const FIRST_TOKEN_VERSION = 1;
const SIGNED_OUT_DESCRIPTION = 'The owner signed this app out of the bridge. Sign in again.';
const NOT_MAC_APP_DESCRIPTION = 'This app is not your Mac app. Sign in again from the Mac app.';
const NOT_OWNER_DESCRIPTION = "This token is not for the bridge's owner.";
// The only sign-in that approves a client: the owner's Google account (never the Mac app's custom-token session).
const OWNER_SIGN_IN_PROVIDER = 'google.com';

/** The tokenVersion a client's record is at: a token issued under any other is refused. */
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
    // The code carries the client's current version (a first CIMD sign-in has no record yet), so a revoke before its exchange refuses it.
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
    // Single use: the code's jti is claimed once. D02 says codes are not stored; this one write per
    // sign-in is the cheapest way to meet OAuth 2.1's single-use rule on a stateless function.
    // The same transaction keeps the now-approved client (approvedClientRecord): a used registration no longer
    // expires, a CIMD client is first recorded, and a revoked one is signed in again. A merge, so it is idempotent.
    // A client past expireAt that TTL hasn't deleted yet still works.
    // A code issued before a revoke is refused; a missing record (a first CIMD sign-in) is at the first version.
    // A base-URL code makes its client the Mac app, and the previous Mac app no longer one (A4).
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
      // Only the marker's create conflict means a replay; a stale code's refusal and any backend failure pass through
      // (the SDK answers server_error for the latter, which is logged here).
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
    // A refresh keeps the audience the sign-in was for, like the code exchange: a connector (/mcp) token
    // must never become a base-URL token, the one /firebase-token accepts.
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

  // Why a token with these claims is refused: it is for another user than the owner, or, from one read of its client's
  // record, the record is gone or at another version than the token's, or the token is for the base URL and the client
  // is not the Mac app. Undefined when it is accepted.
  private async refusalOf(claims: TokenClaims): Promise<string | undefined> {
    if (claims.sub !== this.config.ownerUid) return NOT_OWNER_DESCRIPTION;
    const record = await clientRef(this.db, claims.cid).get();
    if (!record.exists || tokenVersionOf(record) !== claims.ver) return SIGNED_OUT_DESCRIPTION;
    if (this.isBaseUrl(claims.aud) && record.get('macApp') !== true) return NOT_MAC_APP_DESCRIPTION;
    return undefined;
  }

  // The record of the Mac app this sign-in replaces, read in this transaction through the oauthMeta/macApp pointer (read
  // first, so a concurrent designation makes one of the two retry). Undefined when there is none yet (no pointer), it is
  // this client already, or its record is gone.
  private async previousMacApp(transaction: Transaction, recordRef: DocumentReference): Promise<DocumentReference | undefined> {
    const recordId: unknown = (await transaction.get(macAppPointerRef(this.db))).get('recordId');
    if (typeof recordId !== 'string' || recordId === recordRef.id) return undefined;
    const previous = await transaction.get(clientsCollection(this.db).doc(recordId));
    return previous.exists ? previous.ref : undefined;
  }

  // Writes of a Mac-app designation (after every read): the previous Mac app loses macApp and the pointer names this
  // record. This record's own macApp is set by approvedClientRecord.
  private designateMacApp(transaction: Transaction, recordRef: DocumentReference, previousMacApp: DocumentReference | undefined): void {
    if (previousMacApp !== undefined) transaction.update(previousMacApp, { macApp: FieldValue.delete() });
    transaction.set(macAppPointerRef(this.db), { recordId: recordRef.id, designatedAt: FieldValue.serverTimestamp() });
  }

  // Whether this audience is the bridge's base URL (the Mac app's), not the /mcp resource.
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
    // Every code, access and refresh token carries its record's version; one without it predates F004 (or is forged)
    // and is refused.
    if (typ !== 'req' && typeof payload['ver'] !== 'number') throw new Error(`${typ} token has no version`);
    return payload as T;
  }
}

// The gRPC or Node error code a failure carries, for the logs (never its message, which may quote data).
function codeOf(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}
