// The status the menu shows, and the classifiers that map a start or refresh failure to a status.
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/client';
import { NoStoredSessionError, UnreadableCredentialError } from './bridge-auth.js';
import { KeychainLockedError } from './keychain.js';
import { ApiVersionMismatchError, BridgeRefusalError } from './link.js';

// - signedOut: no usable bridge session; "Sign In…" registers again through the browser. reason 'bridgeEnded' means
//   the bridge refused the session for good, and only then is the Keychain item deleted.
// - keychainLocked: the Keychain read was refused; nothing reads the Keychain again until "Unlock Keychain…".
// - networkDown / bridgeUnreachable: an outage (named by whether the Mac is online); the credential and any open link
//   stay, and the session is retried until it succeeds.
// - apiMismatch: the bridge refused the link for another API version; nothing is retried and the Keychain item stays.
export type AppStatus =
  | { state: 'signedOut'; reason?: 'bridgeEnded' }
  | { state: 'signingIn' }
  | { state: 'linked'; host: string }
  | { state: 'networkDown' }
  | { state: 'bridgeUnreachable' }
  | { state: 'keychainLocked' }
  | { state: 'apiMismatch'; appVersion: number; bridgeVersion: number };
type UnusableCredentialState = Extract<AppStatus['state'], 'keychainLocked' | 'signedOut'>;
/** A failed start that stays put: nothing is retried and the Keychain item is kept. */
type HeldStartStatus = Extract<AppStatus, { state: UnusableCredentialState | 'apiMismatch' }>;
export type SignedOutStatus = Extract<AppStatus, { state: 'signedOut' }>;

// OAuth errors that mean the bridge refused a refresh for good (revoked, account gone, token expired, or the
// registration deleted). The client has already retried once by then.
const BRIDGE_REFUSALS: readonly string[] = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];
const UNAUTHORIZED_STATUS = 401;

export function isExpiredSession(error: unknown): boolean {
  return error instanceof BridgeRefusalError && error.status === UNAUTHORIZED_STATUS;
}

/** The bridge refused a refresh for good, ending the sign-in, rather than failing to answer. */
export function isBridgeRefusal(error: unknown): boolean {
  return error instanceof OAuthError && BRIDGE_REFUSALS.includes(error.code);
}

/** The status a failed start holds at, or undefined when the failure should be treated another way. */
export function heldStartStatus(error: unknown): HeldStartStatus | undefined {
  if (error instanceof ApiVersionMismatchError) return apiMismatchStatus(error);
  const unusable = unusableCredentialState(error);
  return unusable === undefined ? undefined : { state: unusable };
}

export function apiMismatchStatus({ appVersion, bridgeVersion }: ApiVersionMismatchError): Extract<AppStatus, { state: 'apiMismatch' }> {
  return { state: 'apiMismatch', appVersion, bridgeVersion };
}

/** The status when the stored credential cannot be used, or undefined for any other failure. */
export function unusableCredentialState(error: unknown): UnusableCredentialState | undefined {
  if (error instanceof KeychainLockedError) return 'keychainLocked';
  if (error instanceof UnreadableCredentialError || error instanceof NoStoredSessionError) return 'signedOut';
  return undefined;
}
