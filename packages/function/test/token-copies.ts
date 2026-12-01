// Expired and long-lived copies of the bridge's own tokens: a live refresh or access token re-signed with the
// emulator bridge's key (read from the functions emulator's secrets file) with other lifetimes or claims.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { DEPLOY_DIR } from '../scripts/package.mjs';

// How long ago an expired token's lifetime ended: well past any clock skew.
const EXPIRED_FOR_S = 60;
// Where the functions emulator reads the bridge's signing key (emulator-env.mjs writes it), and the key's name there.
const EMULATOR_SECRETS_FILE = join(DEPLOY_DIR, '.secret.local');
const SIGNING_KEY_PREFIX = 'OAUTH_SIGNING_KEY=';
// The bridge signs its codes and tokens with HS256 (src/oauth.ts).
const SIGNING_ALG = 'HS256';

/** A signed token's claims, read without verifying it (tests only inspect what the bridge issued). */
export function jwtPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
}

/**
 * A refresh token with this live one's claims (client, owner, audience, issuer) whose 30-day lifetime has passed,
 * signed with the emulator bridge's own key: the bridge refuses it for its expiry alone. Its errors quote no token or key.
 */
export function expiredRefreshToken(refreshToken: string): Promise<string> {
  return expiredCopy(refreshToken, 'refresh token');
}

/** An access token with this live one's claims whose lifetime has passed, signed as expiredRefreshToken is: refused for its expiry alone. */
export function expiredAccessToken(accessToken: string): Promise<string> {
  return expiredCopy(accessToken, 'access token');
}

/**
 * An access or refresh token with this live one's claims but no `ver`, as the bridge issued before revocation existed
 * (F004), signed with the emulator bridge's own key and good for lifetimeS from now. Its errors quote no token or key.
 */
export function versionlessCopy(liveToken: string, lifetimeS: number): Promise<string> {
  return longLivedCopy(liveToken, lifetimeS, ['ver']);
}

/**
 * A token with this live one's claims (less any dropped), signed with the emulator bridge's own key and good for
 * lifetimeS from now: a test's stand-in for a token that outlives the emulator's 5-second access tokens (F005).
 */
export async function longLivedCopy(liveToken: string, lifetimeS: number, dropped: string[] = []): Promise<string> {
  const { key, claims } = await liveClaims(liveToken, 'token');
  for (const claim of dropped) delete claims[claim];
  return signedCopy(key, claims, nowSeconds(), lifetimeS);
}

// The key the functions emulator signs the bridge's codes and tokens with, encoded as src/oauth.ts does (the string's bytes).
async function emulatorSigningKey(): Promise<Uint8Array> {
  const line = (await readFile(EMULATOR_SECRETS_FILE, 'utf8')).split('\n').find((entry) => entry.startsWith(SIGNING_KEY_PREFIX));
  if (!line) throw new Error("the functions emulator's .secret.local holds no OAUTH_SIGNING_KEY");
  return new TextEncoder().encode(line.slice(SIGNING_KEY_PREFIX.length));
}

// A live token the bridge issued, re-signed with the bridge's key as if issued long enough ago that its own lifetime has passed.
async function expiredCopy(liveToken: string, kind: string): Promise<string> {
  const { key, claims } = await liveClaims(liveToken, kind);
  // Only the issue and expiry times are replaced; the lifetime stays the live token's own.
  const lifetimeS = (claims.exp ?? 0) - (claims.iat ?? 0);
  return signedCopy(key, claims, nowSeconds() - lifetimeS - EXPIRED_FOR_S, lifetimeS);
}

// A live token the bridge issued: its claims, verified under the emulator bridge's signing key, and that key.
async function liveClaims(liveToken: string, kind: string): Promise<{ key: Uint8Array; claims: JWTPayload }> {
  const key = await emulatorSigningKey();
  // The live token verifying under the key shows the key is the bridge's, so a copy is refused only for what it changes.
  const { payload } = await jwtVerify(liveToken, key, { algorithms: [SIGNING_ALG] }).catch(() => {
    throw new Error(`the app's ${kind} does not verify under the emulator bridge's signing key (wrong key, or already expired)`);
  });
  return { key, claims: payload };
}

// These claims signed with the bridge's key, issued at issuedAtS and expiring lifetimeS later.
function signedCopy(key: Uint8Array, claims: JWTPayload, issuedAtS: number, lifetimeS: number): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg: SIGNING_ALG }).setIssuedAt(issuedAtS).setExpirationTime(issuedAtS + lifetimeS).sign(key);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1_000);
}
