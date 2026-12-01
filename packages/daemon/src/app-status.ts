// The app's status and the classifiers that map a failure to it, split from app.ts (which publishes the status): the
// status the menu shows, a bridge refusal told from a failure to answer, and the statuses a failed start or refresh
// holds at.
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/client';
import { NoStoredSessionError, UnreadableCredentialError } from './bridge-auth.js';
import { KeychainLockedError } from './keychain.js';
import { ApiVersionMismatchError, BridgeRefusalError } from './link.js';

// 'signedOut' follows a browser sign-in that failed or timed out after opening the sign-in page, a start whose Keychain
// item is not a readable bridge credential, or an "Unlock Keychain…" or a linked app's bridge-session refresh that
// finds no usable bridge session in the Keychain; its menu offers "Sign In…", which starts again through the browser
// (registering anew over such an item, or over the bridge session of a sign-in the bridge ended that the Keychain
// failed to delete). A failure before the page opens, like a first sign-in that cannot reach the bridge, publishes
// nothing. Its reason is 'bridgeEnded' when the bridge refused a restart from the Keychain or a bridge-session refresh
// for good (the owner's account disabled or deleted, the stored sign-in expired, or the app's registration revoked).
// Any link open is closed first.
// 'keychainLocked' follows a start or a bridge-session refresh whose Keychain read was refused because the keychain
// is locked; its menu offers "Unlock Keychain…", which starts again only as a restart (never through the browser), or
// with a link open runs the held refresh once, and nothing reads the Keychain again on its own. None of these
// failures writes to the Keychain, but for a sign-in the bridge ended: that deletes the app's item, so "Sign In…"
// registers again. 'networkDown' and 'bridgeUnreachable' are an outage (named by whether the Mac is online): a start
// once the Keychain holds a bridge session (a restart, or a browser sign-in that saved its tokens), or a linked app's
// bridge-session refresh, got no answer from the bridge or one that is neither a success nor a refusal (such as a
// server error), and no retry has succeeded since. The credential, and the link if one is open, stay, and the bridge
// session is retried until one succeeds (Linked), unless a retry finds the keychain locked, the sign-in ended or the
// API versions mismatched. 'apiMismatch' follows a start, or an outage retry opening the link, whose link the bridge
// refused because the app's and the bridge's API versions differ: no link opens, nothing is retried, and the Keychain
// item stays.
export type AppStatus =
  | { state: 'signedOut'; reason?: 'bridgeEnded' }
  | { state: 'signingIn' }
  | { state: 'linked'; host: string }
  | { state: 'networkDown' }
  | { state: 'bridgeUnreachable' }
  | { state: 'keychainLocked' }
  | { state: 'apiMismatch'; appVersion: number; bridgeVersion: number };
/** The status a start or refresh publishes when the credential the Keychain holds cannot be used. */
type UnusableCredentialState = Extract<AppStatus['state'], 'keychainLocked' | 'signedOut'>;
/** The status a start that failed publishes and stays at, retrying nothing and keeping the Keychain item. */
type HeldStartStatus = Extract<AppStatus, { state: UnusableCredentialState | 'apiMismatch' }>;
export type SignedOutStatus = Extract<AppStatus, { state: 'signedOut' }>;

// The OAuth errors with which the bridge refuses a refresh for good: it no longer accepts the refresh token
// (invalid_grant: the owner revoked the app, the owner's account is disabled or deleted, or the token expired) or the
// registration (invalid_client, unauthorized_client: its record is gone). The client has retried once by then.
const BRIDGE_REFUSALS: readonly string[] = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];
// The HTTP status with which the bridge refuses an app call whose access token has expired (or was revoked).
const UNAUTHORIZED_STATUS = 401;

/** The bridge refused a call because the access token is no longer valid (an expired session). */
export function isExpiredSession(error: unknown): boolean {
  return error instanceof BridgeRefusalError && error.status === UNAUTHORIZED_STATUS;
}

/**
 * Whether the bridge refused a bridge-session refresh for good, ending the sign-in, rather than failing to answer it.
 */
export function isBridgeRefusal(error: unknown): boolean {
  return error instanceof OAuthError && BRIDGE_REFUSALS.includes(error.code);
}

/**
 * The status a failed start holds at (its stored credential unusable, or the API versions mismatched), or undefined
 * when the failure is another.
 */
export function heldStartStatus(error: unknown): HeldStartStatus | undefined {
  if (error instanceof ApiVersionMismatchError) return apiMismatchStatus(error);
  const unusable = unusableCredentialState(error);
  return unusable === undefined ? undefined : { state: unusable };
}

/** The status for a start or refresh whose link the bridge refused for another API version. */
export function apiMismatchStatus({ appVersion, bridgeVersion }: ApiVersionMismatchError): Extract<AppStatus, { state: 'apiMismatch' }> {
  return { state: 'apiMismatch', appVersion, bridgeVersion };
}

/**
 * The status for a start or refresh whose stored credential cannot be used, or undefined when the failure is another.
 */
export function unusableCredentialState(error: unknown): UnusableCredentialState | undefined {
  if (error instanceof KeychainLockedError) return 'keychainLocked';
  if (error instanceof UnreadableCredentialError || error instanceof NoStoredSessionError) return 'signedOut';
  return undefined;
}
