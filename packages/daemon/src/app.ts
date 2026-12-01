// The app's core, with Electron kept at the edge (main.ts): start the bridge session (signing in through the
// browser only when the Keychain holds no bridge session, or when the owner chooses Sign In…), open the link,
// refresh the bridge session before each access token expires (retrying, as a restart does, while the network or
// the bridge is down, and holding it while the keychain is locked), sign out when the bridge ends the sign-in,
// quit, and publish the status the menu shows, and while linked, the owner's connected apps (F004), revoking one
// once the owner confirms it, and while linked, sync the Mac's new messages to the bridge (F005).
// The status and the connected-apps view are latest-value snapshots with listeners (the spike echo app's
// updateStatus/send); the link's open send requests and their changes are passed through as they arrive.
import { OAuthError, OAuthErrorCode, type FetchLike, type StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import type { PushMessagesInput } from '../../function/src/router.js';
import { NoStoredSessionError, refreshStoredSession, startSession, UnreadableCredentialError, type SignInOptions } from './bridge-auth.js';
import type { BridgeTarget } from './bridge.js';
import { failedView, fetchConnectedApps, revokeConnectedApp, type ConnectedApp, type ConnectedAppsView } from './connected-apps.js';
import { Keychain, KeychainLockedError, type KeychainOptions } from './keychain.js';
import { ApiVersionMismatchError, BridgeRefusalError, openLink, type BridgeCallOptions, type Link, type OutboxChange } from './link.js';
import { failureLine, type Logger } from './logger.js';
import { revokeAlert, revokeFailedAlert, type ConfirmAlert } from './menu.js';
import { MessageSync, type MessageSyncPaths } from './sync.js';
import { pushMessages } from './trpc.js';

// 'signedOut' follows a browser sign-in that failed or timed out after opening the sign-in page, a start whose
// Keychain item is not a readable bridge credential, or an "Unlock Keychain…" or a linked app's bridge-session refresh
// that finds no usable bridge session in the Keychain; its menu offers "Sign In…", which starts again through the
// browser (registering anew over such an item, or over the bridge session of a sign-in the bridge ended that the
// Keychain failed to delete). A failure before the page opens, like a first sign-in that cannot reach the bridge,
// publishes nothing. Its reason is 'bridgeEnded' when the bridge refused a restart from the Keychain or a
// bridge-session refresh for good (the owner's account disabled or deleted, the stored sign-in expired, or the app's
// registration revoked). Any link open is closed first.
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
export type AppOptions = {
  bridge: BridgeTarget;
  /** The Keychain to keep the credential in; production passes {} (the login keychain, the real `security`). */
  keychain: Omit<KeychainOptions, 'account'>;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** Ends the process with this exit code; production maps it to Electron's app.exit. */
  exit: (code: number) => void;
  /** How long a browser sign-in waits for the owner before the app returns to Signed out; tests shorten it. */
  signInTimeoutMs?: number;
  /** How long after a restart or a refresh that could not reach the bridge the app tries again; tests shorten it. */
  retryDelayMs?: number;
  /**
   * The least time between the starts of a connected-apps fetch and one a bridge-session refresh or a menu open
   * would start; tests shorten it.
   */
  connectedAppsGapMs?: number;
  /** The fetch for every call to the bridge's public address (not Firebase's traffic); the global fetch when omitted. */
  fetch?: FetchLike;
  /**
   * Whether the Mac has a network, asked only to name an outage (network down, or bridge unreachable); production
   * passes Electron's net.isOnline, and the Mac counts as online when it is omitted.
   */
  isOnline?: () => boolean;
  /** The API version the app speaks to the bridge; the shared API_VERSION when omitted, as production does. Tests set another. */
  apiVersion?: number;
  /** Shows a confirmation alert and resolves with the index of the button the owner chose; production shows the native one. */
  confirm: (alert: ConfirmAlert) => Promise<number>;
  /** Where live message sync reads the Mac's Messages and Contacts and keeps its watermark (F005); no sync when omitted. */
  messageSync?: MessageSyncPaths;
};
/** An open send request's fields as the bridge stores them (D03 outbox); `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;
type StatusListener = (status: AppStatus) => void;
type ConnectedAppsListener = (view: ConnectedAppsView) => void;
type OutboxListener = (change: OutboxChange) => void;
type StartOptions = Pick<SignInOptions, 'replaceStored' | 'restartOnly'>;
/** The status a start or refresh publishes when the credential the Keychain holds cannot be used. */
type UnusableCredentialState = Extract<AppStatus['state'], 'keychainLocked' | 'signedOut'>;
/** The status a start that failed publishes and stays at, retrying nothing and keeping the Keychain item. */
type HeldStartStatus = Extract<AppStatus, { state: UnusableCredentialState | 'apiMismatch' }>;
type SignedOutStatus = Extract<AppStatus, { state: 'signedOut' }>;
/** Why the bridge's revoke call failed (the error it threw). */
type RevokeFailure = { error: unknown };

const NO_SEND_REQUESTS: ReadonlyMap<string, SendRequestFields> = new Map();
// Refresh halfway through each access token's lifetime, counted from when the session call returned them: well before expiry
// for production's hour, and for the emulator's 5 s tokens still 1.5 s ahead of the earliest exp the bridge can
// give (its exp counts whole seconds from issue, so a 5 s token may expire 4 s after it arrives). A revoked
// session is then caught promptly and the refresh token keeps rotating.
const REFRESH_AT_LIFETIME_FRACTION = 1 / 2;
// How long the owner has to finish a browser sign-in before it ends (no design doc fixes a value).
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1_000;
// How long the app waits to try the bridge again after an outage (no design doc fixes a value).
const OUTAGE_RETRY_DELAY_MS = 30 * 1_000;
// A bridge-session refresh or a menu open refetches the connected apps only this long after the last fetch started
// (F004): so the emulator's 5 s tokens do not fetch every 2.5 s.
const CONNECTED_APPS_GAP_MS = 60 * 1_000;
// The OAuth errors with which the bridge refuses a refresh for good: it no longer accepts the refresh token
// (invalid_grant: the owner revoked the app, the owner's account is disabled or deleted, or the token expired) or the
// registration (invalid_client, unauthorized_client: its record is gone). The client has retried once by then.
const BRIDGE_REFUSALS: readonly string[] = [OAuthErrorCode.InvalidGrant, OAuthErrorCode.InvalidClient, OAuthErrorCode.UnauthorizedClient];
// The HTTP status with which the bridge refuses an app call whose access token has expired (or was revoked).
const UNAUTHORIZED_STATUS = 401;
// The HTTP status with which the bridge answers a revoke of an id it holds no registration under.
const NOT_FOUND_STATUS = 404;

/** When the next refresh is due, in ms from now: partway through the lifetime of tokens received at `receivedAtMs`, never negative. */
export function refreshDelayMs({ expiresInS, receivedAtMs, nowMs }: { expiresInS: number; receivedAtMs: number; nowMs: number }): number {
  return Math.max(0, receivedAtMs + expiresInS * 1_000 * REFRESH_AT_LIFETIME_FRACTION - nowMs);
}

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
  private readonly outboxListeners = new Set<OutboxListener>();
  private readonly connectedAppsListeners = new Set<ConnectedAppsListener>();
  private latest: AppStatus | undefined;
  // While linked only: the latest bridge access token (memory only, never logged), the connected-apps view, and how
  // many list fetches have started (only the newest one's result is shown), how many have not settled yet, and when
  // the last one started.
  private accessToken: string | undefined;
  private connectedAppsView: ConnectedAppsView | undefined;
  private connectedAppsFetches = 0;
  private connectedAppsInFlight = 0;
  private connectedAppsStartedAtMs = Number.NEGATIVE_INFINITY;
  // The ids of the connected apps being revoked, kept apart from the fetched view so a fetch landing meanwhile keeps
  // them, and the revoke's alert that is open, if any (only one at a time).
  private readonly revokingIds = new Set<string>();
  private openAlert: Promise<number> | undefined;
  private link: Link | undefined;
  // While linked only (and only with options.messageSync): the live message sync; and the stop of every earlier one,
  // which the next waits for, so one pass runs at a time and the watermark it reads is the last one saved.
  private messageSync: MessageSync | undefined;
  private messageSyncStopped: Promise<unknown> = Promise.resolve();
  // The sign-in page opened for the sign-in in progress (set only while signing in); memory only, since it
  // carries the PKCE challenge.
  private pendingSignInPage: URL | undefined;
  // The next bridge-session refresh or outage retry, and the one in progress, if any (stop waits for it).
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshing: Promise<void> | undefined;
  // From start() until stop(): only then does a refresh or retry schedule another, or open the link.
  private running = false;
  // The start or refresh "Unlock Keychain…" runs, while it is in progress (another click then does nothing).
  private unlocking: Promise<void> | undefined;

  constructor(private readonly options: AppOptions) {
    // One item per bridge: the account is the bridge's host.
    this.keychain = new Keychain({ ...options.keychain, account: options.bridge.baseUrl.host });
  }

  /** The last status published, or undefined until the first one is published. */
  get status(): AppStatus | undefined {
    return this.latest;
  }

  /** The Firebase user the link is signed in as, or null while unlinked. */
  get firebaseUser(): User | null {
    return this.link?.auth.currentUser ?? null;
  }

  /** What the menu's Connected Apps section shows while linked; undefined while not linked. */
  get connectedApps(): ConnectedAppsView | undefined {
    return this.connectedAppsView;
  }

  /** The ids of the connected apps whose revoke is in flight; the menu shows their rows as revoking. */
  get revoking(): ReadonlySet<string> {
    return this.revokingIds;
  }

  /** The open send requests the link holds, by requestId; empty while unlinked. */
  get openSendRequests(): ReadonlyMap<string, SendRequestFields> {
    return this.link?.outbox ?? NO_SEND_REQUESTS;
  }

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Each change to the connected-apps view while linked (a fetch's result, or a revoke starting or ending); a status
   * change publishes the rest.
   */
  onConnectedApps(listener: ConnectedAppsListener): () => void {
    this.connectedAppsListeners.add(listener);
    return () => this.connectedAppsListeners.delete(listener);
  }

  /** Each change to the open send requests, in the order it happened, while linked. */
  onOutboxChange(listener: OutboxListener): () => void {
    this.outboxListeners.add(listener);
    return () => this.outboxListeners.delete(listener);
  }

  /**
   * Starts the bridge session (first launch: through the browser; a restart: from the Keychain), then opens the live link.
   * A browser sign-in that fails or times out after opening the sign-in page publishes Signed out, and the start
   * rejects; starting again signs in through the browser once more, keeping the registration the Keychain holds.
   * A start that fails once the Keychain holds a bridge session (a restart, or a browser sign-in that saved its tokens
   * and whose link then fails), other than as below, publishes the outage and resolves, and is retried until it links.
   * A restart the bridge refuses for good ends the sign-in as a refused refresh does (Signed out, the Keychain item
   * deleted) and resolves. A start whose stored credential cannot be used (the Keychain read refused as locked, an item
   * that is not a readable bridge credential, or with `restartOnly`, no bridge session at all) publishes Keychain
   * locked or Signed out and resolves. A start whose link the bridge refuses for another API version publishes the
   * API mismatch and resolves. None of these opens the browser, and only the outage is retried.
   */
  async start({ replaceStored = false, restartOnly = false }: StartOptions = {}): Promise<void> {
    this.running = true;
    // Whether the Keychain holds a bridge session to retry from: from a restart's first refresh, or once a browser sign-in saved its tokens.
    let sessionStored = false;
    try {
      const tokens = await this.startSession({
        onRestart: () => {
          sessionStored = true;
        },
        replaceStored,
        restartOnly,
      });
      sessionStored = true;
      const receivedAtMs = Date.now();
      const link = await this.openLiveLink(tokens);
      // A stop() that landed meanwhile has returned without this link: close it here, so nothing stays linked.
      if (!this.running) {
        await link.close();
        return;
      }
      this.link = link;
      this.accessToken = tokens.access_token;
      this.publishLinked();
      this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      await this.afterFailedStart(error, sessionStored);
    }
  }

  /**
   * The owner chose "Sign In…": starts again through the browser, registering anew over an item that is not a readable
   * bridge credential or that still holds the bridge session of a sign-in the bridge ended (its delete failed).
   */
  signIn(): Promise<void> {
    return this.start({ replaceStored: true });
  }

  /**
   * The owner chose "Unlock Keychain…": with a link open, runs the refresh the locked keychain held (one read, so macOS
   * shows its unlock prompt), which resumes the refresh schedule once it succeeds, or signs out as any failed refresh
   * does when the Keychain holds no usable bridge session or the bridge refuses it. Otherwise restarts from the Keychain
   * (also one read), which signs out as any restart does when the bridge refuses it, and with no bridge session there,
   * publishes Signed out without opening the browser. A call while that refresh or start is still in progress does nothing.
   */
  async unlockKeychain(): Promise<void> {
    if (this.unlocking) return;
    this.unlocking = this.link ? this.refreshNow() : this.start({ restartOnly: true });
    try {
      await this.unlocking;
    } finally {
      this.unlocking = undefined;
    }
  }

  /**
   * The menu opened (and, from refreshSession, a bridge-session refresh succeeded): while linked, fetches the connected
   * apps again, unless a fetch is in flight or the last one started less than the least gap ago.
   */
  refreshConnectedApps(): void {
    const { connectedAppsGapMs = CONNECTED_APPS_GAP_MS } = this.options;
    if (this.connectedAppsInFlight > 0 || Date.now() - this.connectedAppsStartedAtMs < connectedAppsGapMs) return;
    this.loadConnectedApps();
  }

  /**
   * The owner chose "Revoke…" on a connected app's row: asks to confirm (a click while an alert is open is ignored), and
   * on Revoke revokes it on the bridge. A revoke that failed is not tried again: once the row is back and the list is
   * being fetched again, an alert says the app is still connected and why (offline, or the bridge didn't answer), once
   * any other open alert has closed.
   */
  async revoke(app: ConnectedApp): Promise<void> {
    const alert = revokeAlert(app);
    const chosen = await this.showAlert(alert);
    const accessToken = this.accessToken;
    if (chosen !== alert.defaultId || accessToken === undefined) return;
    const failure = await this.revokeOnBridge(app, accessToken);
    // A revoke refused for an expired session whose renewal then left Linked ends as that renewal did (F003): no alert.
    if (failure === undefined || (isExpiredSession(failure.error) && this.accessToken === undefined)) return;
    // Offline is read now, when the revoke has failed; a Mac with no isOnline counts as online.
    await this.showAlertWhenClosed(revokeFailedAlert(app, this.options.isOnline?.() === false));
  }

  /** While signing in, opens the same sign-in page once more; finishing on either page completes the sign-in. */
  async reopenSignIn(): Promise<void> {
    if (this.pendingSignInPage === undefined) return;
    await this.options.openBrowser(this.pendingSignInPage);
  }

  /**
   * Closes the link and ends the refresh and retry schedule, waiting for one in progress. A start still in progress
   * is not waited for: it may finish its own stored-credential refresh, then closes any link it opens.
   */
  async stop(): Promise<void> {
    // Stopped first, so a start, refresh or retry still in progress schedules nothing. A link a refresh or retry
    // opens is closed here; one a start opens, that start closes.
    this.running = false;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    await this.refreshing;
    await this.stopMessageSync();
    // Nothing fetches the connected apps once stopped (a menu opened after stop finds no token).
    this.accessToken = undefined;
    const link = this.link;
    this.link = undefined;
    await link?.close();
  }

  /**
   * The owner quits: close the link and exit successfully, so the LaunchAgent's KeepAlive leaves the app quit.
   * The Keychain item stays, so the next start relinks without the browser.
   */
  async quit(): Promise<void> {
    try {
      await this.stop();
    } finally {
      this.options.exit(0);
    }
  }

  // A start whose stored credential cannot be used or whose link the bridge refused for another API version, or any
  // failed start once the Keychain holds a bridge session (a restart, or a browser sign-in that saved its tokens), logs
  // why (one line, quoting nothing of the item or of `security`'s output) and says so in the menu: a refusal from the
  // bridge ends the sign-in as a refused refresh does, and any other failure is retried as an outage. Any failure before
  // the Keychain holds a session rejects the start. Once stopped (even mid-start), the menu is left as it is.
  private async afterFailedStart(error: unknown, sessionStored: boolean): Promise<void> {
    const held = heldStartStatus(error);
    if (!held && !sessionStored) throw error;
    const refused = sessionStored && isBridgeRefusal(error);
    this.options.logger.error(failureLine('starting the bridge session', error));
    if (refused) await this.endSignIn({ state: 'signedOut', reason: 'bridgeEnded' });
    else if (!held) this.retryAfterOutage();
    else if (this.running) this.updateStatus(held);
  }

  private async startSession(session: Pick<SignInOptions, 'onRestart'> & StartOptions): Promise<StoredOAuthTokens> {
    const { bridge, logger, fetch, signInTimeoutMs = SIGN_IN_TIMEOUT_MS } = this.options;
    try {
      return await startSession({
        ...session,
        baseUrl: bridge.baseUrl,
        keychain: this.keychain,
        openBrowser: (url) => this.openSignInPage(url),
        logger,
        signInTimeoutMs,
        fetch,
      });
    } catch (error) {
      // Only a browser sign-in that opened its page leaves one pending; a failure before the page opens publishes
      // nothing here (start publishes the others, as afterFailedStart says).
      if (this.pendingSignInPage !== undefined) this.updateStatus({ state: 'signedOut' });
      throw error;
    } finally {
      // The page is only good while its sign-in's return address is open.
      this.pendingSignInPage = undefined;
    }
  }

  private scheduleRefresh({ expires_in }: StoredOAuthTokens, receivedAtMs: number): void {
    if (expires_in === undefined) {
      this.options.logger.error('the bridge gave no access-token lifetime; the bridge session will not be refreshed');
      return;
    }
    this.refreshAfter(refreshDelayMs({ expiresInS: expires_in, receivedAtMs, nowMs: Date.now() }));
  }

  // One timer for the next refresh and for a retry, so stop() cancels either the same way; once stopped, none is set.
  private refreshAfter(delayMs: number): void {
    if (!this.running) return;
    this.refreshTimer = setTimeout(() => {
      void this.refreshNow();
    }, delayMs);
  }

  // Runs a bridge-session refresh (or outage retry) now, as the one in progress that stop() waits for. Any refresh or
  // retry still armed is dropped: this one arms the next as it ends.
  private refreshNow(): Promise<void> {
    clearTimeout(this.refreshTimer);
    this.refreshing = this.refreshSession();
    return this.refreshing;
  }

  // The first refresh that succeeds makes the app Linked; a restart that got no answer has no link yet, so the retry
  // that succeeds opens it. Any other that succeeds refetches the connected apps, as refreshConnectedApps allows. A
  // failed refresh ends as afterFailedRefresh says.
  private async refreshSession(): Promise<void> {
    const { bridge, logger, fetch } = this.options;
    try {
      const tokens = await refreshStoredSession({ baseUrl: bridge.baseUrl, keychain: this.keychain, logger, fetch });
      const receivedAtMs = Date.now();
      // A sync call refused for another API version meanwhile holds the app at that status.
      if (this.latest?.state === 'apiMismatch') return;
      if (this.running && !this.link) this.link = await this.openLiveLink(tokens);
      if (!this.running) return;
      this.accessToken = tokens.access_token;
      if (this.latest?.state !== 'linked') this.publishLinked();
      else this.refreshConnectedApps();
      this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      logger.error(failureLine('refreshing the bridge session', error));
      await this.afterFailedRefresh(error);
    } finally {
      this.refreshing = undefined;
    }
  }

  // Whichever refresh failed (scheduled, an outage retry, or the held refresh "Unlock Keychain…" runs with a link open):
  // a Keychain read refused because the keychain is locked keeps the credential and the link, even during an outage,
  // but publishes Keychain locked and schedules nothing: only "Unlock Keychain…" refreshes again (never from memory,
  // since the rotated refresh token could not be saved). A Keychain that holds no usable bridge session ends the
  // sign-in, leaving any item for "Sign In…" to replace; a refusal from the bridge ends it too, and the item with it. A
  // retry whose link the bridge refused for another API version keeps the credential, publishes the API mismatch and
  // schedules nothing, as such a start does. Any other failure (no answer from the bridge, at discovery, at the token
  // request or at the link, or an answer that is neither a success nor a refusal) keeps the credential and the link and
  // is retried as an outage, however each retry fails.
  private async afterFailedRefresh(error: unknown): Promise<void> {
    const unusable = unusableCredentialState(error);
    if (unusable === 'keychainLocked') this.holdUntilUnlocked();
    else if (unusable === 'signedOut') await this.endSignIn({ state: 'signedOut' });
    else if (isBridgeRefusal(error)) await this.endSignIn({ state: 'signedOut', reason: 'bridgeEnded' });
    else if (error instanceof ApiVersionMismatchError) await this.holdAtApiMismatch(error);
    else this.retryAfterOutage();
  }

  // Every end of a sign-in while the app runs comes here, and none opens the browser: the link closes, and the menu
  // shows Signed out. When the bridge ended the sign-in, the whole Keychain item goes, registration and tokens, so
  // "Sign In…" registers again: a revoked registration cannot be reused. Once stopped (even mid-refresh), the menu is
  // left as it is.
  private async endSignIn(status: SignedOutStatus): Promise<void> {
    await this.closeLink();
    if (status.reason === 'bridgeEnded') await this.forgetCredential();
    if (this.running) this.updateStatus(status);
  }

  // This Mac's own registration was revoked. A refresh in progress settles first: it either fails now, ending the sign-in
  // itself, or got tokens the revoke already killed and must not open a link once the sign-in has ended.
  private async endRevokedSignIn(): Promise<void> {
    await this.refreshing;
    await this.endSignIn({ state: 'signedOut', reason: 'bridgeEnded' });
  }

  // A delete that fails is logged (its exit status only), and the sign-out goes on.
  private async forgetCredential(): Promise<void> {
    try {
      await this.keychain.delete();
    } catch (error) {
      this.options.logger.error(failureLine('deleting the Keychain item', error));
    }
  }

  // The keychain is locked: publish so, and arm nothing. Once stopped (even mid-refresh), the menu is left as it is.
  private holdUntilUnlocked(): void {
    if (this.running) this.updateStatus({ state: 'keychainLocked' });
  }

  // No refresh or retry stays armed, and the link closes (its listener, then its Firebase sign-in).
  private async closeLink(): Promise<void> {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    const link = this.link;
    this.link = undefined;
    await link?.close();
  }

  // The bridge refused the link or a sync call for another API version: publish so (which stops message sync), and
  // close any link. Once stopped, the menu is left as it is.
  private async holdAtApiMismatch(error: ApiVersionMismatchError): Promise<void> {
    if (this.running) this.updateStatus(apiMismatchStatus(error));
    await this.closeLink();
  }

  // The outage is named by whether the Mac has a network, and published only when that changes, so a retry that
  // fails the same way leaves the menu as it is. Once stopped (even mid-start or mid-retry), nothing is retried.
  private retryAfterOutage(): void {
    if (!this.running) return;
    const { isOnline = () => true, retryDelayMs = OUTAGE_RETRY_DELAY_MS } = this.options;
    const state = isOnline() ? 'bridgeUnreachable' : 'networkDown';
    if (this.latest?.state !== state) this.updateStatus({ state });
    this.refreshAfter(retryDelayMs);
  }

  private openLiveLink({ access_token }: StoredOAuthTokens): Promise<Link> {
    const { bridge, logger, fetch, apiVersion } = this.options;
    return openLink({ bridge, accessToken: access_token, logger, fetch, apiVersion, onChange: (change) => this.publishOutboxChange(change) });
  }

  // Becoming Linked (the first link, or a relink) shows the list loading and fetches it.
  private publishLinked(): void {
    this.connectedAppsView = { kind: 'loading' };
    this.updateStatus({ state: 'linked', host: this.options.bridge.baseUrl.host });
    this.options.logger.info('linked');
    this.loadConnectedApps();
    this.startMessageSync();
  }

  // Sync runs while linked; each call renews an expired bridge session as the app's other bridge calls do.
  private startMessageSync(): void {
    const { messageSync, bridge, logger } = this.options;
    if (messageSync === undefined || this.messageSync !== undefined) return;
    const sync = new MessageSync({ ...messageSync, bridgeUrl: bridge.baseUrl, logger, push: (input, signal) => this.pushMessages(input, signal) });
    this.messageSync = sync;
    void this.messageSyncStopped.then(() => {
      // Unless it was stopped meanwhile.
      if (this.messageSync === sync) sync.start();
    });
  }

  private async stopMessageSync(): Promise<void> {
    const sync = this.messageSync;
    this.messageSync = undefined;
    if (sync !== undefined) this.messageSyncStopped = Promise.all([this.messageSyncStopped, sync.stop()]);
    await this.messageSyncStopped;
  }

  private async pushMessages(input: PushMessagesInput, signal: AbortSignal): Promise<void> {
    const accessToken = this.accessToken;
    if (accessToken === undefined) throw new Error('not linked');
    await this.withRenewedSession(accessToken, (token) => pushMessages(this.bridgeCall(token), input, signal)).catch((error: unknown) => {
      if (error instanceof ApiVersionMismatchError) {
        void this.holdAtApiMismatch(error).catch((closeError: unknown) => this.options.logger.error(failureLine('closing the link', closeError)));
      }
      throw error;
    });
  }

  // Shows this alert and resolves with the index of the button the owner chose; while another alert is open, shows
  // nothing and resolves undefined (one alert at a time).
  private async showAlert(alert: ConfirmAlert): Promise<number | undefined> {
    return this.openAlert === undefined ? this.showOpenAlert(alert) : undefined;
  }

  // Shows this alert once no other alert is open (one alert at a time), and resolves with the button the owner chose.
  private async showAlertWhenClosed(alert: ConfirmAlert): Promise<number> {
    while (this.openAlert !== undefined) await this.openAlert.catch(() => undefined);
    return this.showOpenAlert(alert);
  }

  private async showOpenAlert(alert: ConfirmAlert): Promise<number> {
    const shown = this.options.confirm(alert);
    this.openAlert = shown;
    try {
      return await shown;
    } finally {
      this.openAlert = undefined;
    }
  }

  // Revokes the app on the bridge while its row shows as revoking, and resolves to its failure, if any. Success
  // drops the row, or for this Mac's own row signs the app out as when the bridge ends its sign-in; a failure is logged
  // (never the token). Either way the row stops revoking and, while still linked, the list is fetched again.
  private async revokeOnBridge(app: ConnectedApp, accessToken: string): Promise<RevokeFailure | undefined> {
    this.revokingIds.add(app.id);
    this.publishConnectedApps();
    try {
      const failure = await this.revokedOnBridge(app, accessToken);
      if (failure === undefined && app.isThisCaller) await this.endRevokedSignIn();
      else if (failure === undefined) this.dropConnectedApp(app.id);
      return failure;
    } finally {
      this.revokingIds.delete(app.id);
      this.publishConnectedApps();
      this.loadConnectedApps();
    }
  }

  // Only the bridge's revoke call (made again once if the session had expired) can fail the revoke; a failure is logged.
  // A bridge that holds no registration under this id (404) has none to revoke: the app is gone either way.
  private async revokedOnBridge(app: ConnectedApp, accessToken: string): Promise<RevokeFailure | undefined> {
    try {
      await this.withRenewedSession(accessToken, (token) => revokeConnectedApp(this.bridgeCall(token), app.id));
      return undefined;
    } catch (error) {
      if (error instanceof BridgeRefusalError && error.status === NOT_FOUND_STATUS) return undefined;
      this.options.logger.error(failureLine('revoking a connected app', error));
      return { error };
    }
  }

  // Makes a bridge call with this access token. When the bridge answers 401 because the session expired while the app
  // runs and is linked, the bridge session is refreshed now (or the refresh in progress is awaited) and, while still
  // running and linked, the call is made once more with the new token, silently. A refused refresh signs out as any
  // refresh does, and the call's refusal stands.
  private async withRenewedSession<T>(accessToken: string, call: (accessToken: string) => Promise<T>): Promise<T> {
    try {
      return await call(accessToken);
    } catch (error) {
      if (!isExpiredSession(error) || !this.isRunningLinked()) throw error;
      await (this.refreshing ?? this.refreshNow());
      // A refresh that did not succeed has left Linked, dropping the access token.
      const renewed = this.accessToken;
      if (renewed === undefined || !this.running) throw error;
      return call(renewed);
    }
  }

  // The options of a call to the bridge made with this access token.
  private bridgeCall(accessToken: string): BridgeCallOptions {
    const { bridge, fetch, apiVersion } = this.options;
    return { bridge, accessToken, fetch, apiVersion };
  }

  // The access token is kept only while linked.
  private isRunningLinked(): boolean {
    return this.running && this.accessToken !== undefined;
  }

  // Fetches the list while linked (the access token is kept only then). A failure is logged (the refusal's HTTP status
  // or both API versions, never the token) and shown in the menu.
  private loadConnectedApps(): void {
    const { logger } = this.options;
    const accessToken = this.accessToken;
    if (accessToken === undefined) return;
    const fetchNumber = ++this.connectedAppsFetches;
    this.connectedAppsInFlight++;
    this.connectedAppsStartedAtMs = Date.now();
    void this.withRenewedSession(accessToken, (token) => fetchConnectedApps(this.bridgeCall(token)))
      .then(
        (apps) => this.showConnectedApps(fetchNumber, { kind: 'loaded', apps }),
        (error: unknown) => {
          logger.error(failureLine('loading the connected apps', error));
          this.showConnectedApps(fetchNumber, failedView(this.connectedAppsView));
        },
      )
      .finally(() => this.connectedAppsInFlight--);
  }

  // Only the newest fetch's result is shown, and only while the app still runs and is linked.
  private showConnectedApps(fetchNumber: number, view: ConnectedAppsView): void {
    if (fetchNumber !== this.connectedAppsFetches || !this.running || this.latest?.state !== 'linked') return;
    this.connectedAppsView = view;
    this.publishConnectedApps();
  }

  // A revoked app leaves the list shown at once, before the list is fetched again.
  private dropConnectedApp(id: string): void {
    const view = this.connectedAppsView;
    if (view?.kind === 'loaded') this.connectedAppsView = { ...view, apps: view.apps.filter((app) => app.id !== id) };
  }

  // While linked only: with no view, the status change that dropped it has published already.
  private publishConnectedApps(): void {
    const view = this.connectedAppsView;
    if (view === undefined) return;
    for (const listener of this.connectedAppsListeners) listener(view);
  }

  // Only a browser sign-in says "Signing in…": a restart from the Keychain publishes nothing until it links or fails.
  private async openSignInPage(url: URL): Promise<void> {
    this.pendingSignInPage = url;
    this.updateStatus({ state: 'signingIn' });
    await this.options.openBrowser(url);
  }

  // Leaving Linked drops the connected-apps view and the access token kept for it, and stops the message sync.
  private updateStatus(status: AppStatus): void {
    if (status.state !== 'linked') {
      this.connectedAppsView = undefined;
      this.accessToken = undefined;
      void this.stopMessageSync();
    }
    this.latest = status;
    for (const listener of this.listeners) listener(status);
  }

  private publishOutboxChange(change: OutboxChange): void {
    for (const listener of this.outboxListeners) listener(change);
  }
}

// The bridge refused a call because the access token is no longer valid (an expired session).
function isExpiredSession(error: unknown): boolean {
  return error instanceof BridgeRefusalError && error.status === UNAUTHORIZED_STATUS;
}

/** Whether the bridge refused a bridge-session refresh for good, ending the sign-in, rather than failing to answer it. */
function isBridgeRefusal(error: unknown): boolean {
  return error instanceof OAuthError && BRIDGE_REFUSALS.includes(error.code);
}

/** The status a failed start holds at (its stored credential unusable, or the API versions mismatched), or undefined when the failure is another. */
function heldStartStatus(error: unknown): HeldStartStatus | undefined {
  if (error instanceof ApiVersionMismatchError) return apiMismatchStatus(error);
  const unusable = unusableCredentialState(error);
  return unusable === undefined ? undefined : { state: unusable };
}

/** The status for a start or refresh whose link the bridge refused for another API version. */
function apiMismatchStatus({ appVersion, bridgeVersion }: ApiVersionMismatchError): Extract<AppStatus, { state: 'apiMismatch' }> {
  return { state: 'apiMismatch', appVersion, bridgeVersion };
}

/** The status for a start or refresh whose stored credential cannot be used, or undefined when the failure is another. */
function unusableCredentialState(error: unknown): UnusableCredentialState | undefined {
  if (error instanceof KeychainLockedError) return 'keychainLocked';
  if (error instanceof UnreadableCredentialError || error instanceof NoStoredSessionError) return 'signedOut';
  return undefined;
}
