// The app's core, with Electron kept at the edge (main.ts): the bridge session and its refresh, the live link, the
// status the menu shows, and what runs while linked (message sync, the sender, send pause, time zone sync).
import type { StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { AlertGate } from './alert-gate.js';
import { OUTAGE_RETRY_DELAY_MS, SIGN_IN_TIMEOUT_MS, type AppOptions, type SendRequestFields } from './app-options.js';
import { apiMismatchStatus, heldStartStatus, isBridgeRefusal, isExpiredSession, unusableCredentialState, type AppStatus, type SignedOutStatus } from './app-status.js';
import { refreshStoredSession, startSession, type SignInOptions } from './bridge-auth.js';
import { FailedSends } from './failed-sends.js';
import type { CloudCopyView } from './history-state.js';
import { Keychain } from './keychain.js';
import { ApiVersionMismatchError, openLink, type BridgeCallOptions, type Link, type OutboxChange } from './link.js';
import { LinkedSync } from './linked-sync.js';
import { failureLine } from './logger.js';
import { OwnerTimezoneSync } from './owner-timezone.js';
import { PermissionCheck } from './permissions.js';
import { SendPause } from './send-pause.js';
import { Sender } from './sender.js';

type StatusListener = (status: AppStatus) => void;
type OutboxListener = (change: OutboxChange) => void;
type StartOptions = Pick<SignInOptions, 'replaceStored' | 'restartOnly'>;

const NO_SEND_REQUESTS: ReadonlyMap<string, SendRequestFields> = new Map();
// Refresh halfway through each token's lifetime. The emulator's 5 s tokens may expire 4 s after arrival (exp counts
// whole seconds from issue), so this still lands ahead of expiry, and a revoked session is caught promptly.
const REFRESH_AT_LIFETIME_FRACTION = 1 / 2;

/** Ms from now until the next refresh is due, never negative. */
export function refreshDelayMs({ expiresInS, receivedAtMs, nowMs }: { expiresInS: number; receivedAtMs: number; nowMs: number }): number {
  return Math.max(0, receivedAtMs + expiresInS * 1_000 * REFRESH_AT_LIFETIME_FRACTION - nowMs);
}

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
  private readonly outboxListeners = new Set<OutboxListener>();
  private latest: AppStatus | undefined;
  // Set only while linked; memory only, never logged.
  private accessToken: string | undefined;
  private link: Link | undefined;
  private readonly messageSync: LinkedSync;
  // Only with message sync's chat.db.
  private readonly sender: Sender | undefined;
  private readonly ownerTimezone: OwnerTimezoneSync | undefined;
  /** The app's single owner of the send-pause flag, read by the menu, the sender and the popover. */
  readonly sendPause: SendPause;
  /** Whether a failed send is unseen; cleared when History is opened. */
  readonly failedSends: FailedSends;
  /** Polled from start() until stop(), in every state. */
  readonly permissions: PermissionCheck;
  // Set only while signing in; memory only, since it carries the PKCE challenge.
  private pendingSignInPage: URL | undefined;
  // stop() waits for the refresh in progress.
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshing: Promise<void> | undefined;
  // Only while running does a refresh or retry schedule another, or open the link.
  private running = false;
  // A second "Unlock Keychain…" click while one is in progress does nothing.
  private unlocking: Promise<void> | undefined;

  constructor(private readonly options: AppOptions) {
    // One item per bridge: the account is the bridge's host.
    this.keychain = new Keychain({ ...options.keychain, account: options.bridge.baseUrl.host });
    const alerts = new AlertGate(options.confirm);
    this.messageSync = new LinkedSync({ ...options, alerts, bridgeUrl: options.bridge.baseUrl, syncCall: (request) => this.syncCall(request) });
    const { messageSync, send, logger } = options;
    this.sendPause = new SendPause({ logger, call: (request) => this.syncCall(request) });
    this.failedSends = new FailedSends();
    const { permissions } = options;
    this.permissions = new PermissionCheck(permissions && { messagesDir: messageSync?.messagesDir, ...permissions });
    if (messageSync !== undefined) {
      const { messagesDir } = messageSync;
      const pause = { paused: () => this.sendPause.paused === true, onPaused: () => this.sendPause.observe(true) };
      this.sender = new Sender({ ...send, ...pause, messagesDir, logger, call: (request) => this.syncCall(request), openRequests: () => this.openSendRequests });
      this.sendPause.onChange((paused) => {
        if (paused === false) this.sender?.resume();
      });
    }
    if (options.ownerTimezone !== undefined) this.ownerTimezone = new OwnerTimezoneSync({ ...options.ownerTimezone, logger, call: (request) => this.syncCall(request) });
  }

  /** Undefined until the first status is published. */
  get status(): AppStatus | undefined {
    return this.latest;
  }

  /** Null while unlinked. */
  get firebaseUser(): User | null {
    return this.link?.auth.currentUser ?? null;
  }

  get cloudCopy(): CloudCopyView | undefined {
    return this.messageSync.cloudCopy;
  }

  /** Saved on this Mac at once; none without message sync. */
  get captioning(): LinkedSync['captioning'] {
    return this.messageSync.captioning;
  }

  /** None while no sync runs. */
  get syncHealth(): LinkedSync['health'] {
    return this.messageSync.health;
  }

  /** Fires on each health change, and when the sync stops. */
  onSyncHealth(listener: () => void): () => void {
    return this.messageSync.onHealth(listener);
  }

  /** By requestId; empty while unlinked. */
  get openSendRequests(): ReadonlyMap<string, SendRequestFields> {
    return this.link?.outbox ?? NO_SEND_REQUESTS;
  }

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onCloudCopy(listener: (view: CloudCopyView) => void): () => void {
    return this.messageSync.onChange(listener);
  }

  /** Changes arrive in the order they happened. */
  onOutboxChange(listener: OutboxListener): () => void {
    this.outboxListeners.add(listener);
    return () => this.outboxListeners.delete(listener);
  }

  /**
   * A popover panel's bridge call, made like the sync's: rejects while unlinked, renews an expired session, and holds
   * the app at an API mismatch.
   */
  callBridge<T>(request: (call: BridgeCallOptions) => Promise<T>): Promise<T> {
    return this.syncCall(request).catch((error: unknown) => {
      this.options.logger.error(failureLine('a panel’s bridge call', error));
      throw error;
    });
  }

  /**
   * What a launch runs (main.ts): a restart from the Keychain, never the browser. With no session stored (a first
   * launch, or a sign-in never finished) the menu shows "Signed out", and the browser opens only from "Sign In…".
   */
  launch(): Promise<void> {
    return this.start({ restartOnly: true });
  }

  /**
   * Starts the bridge session (the browser when none is stored, unless `restartOnly`; the Keychain otherwise), then
   * opens the live link. Rejects only when it fails before the Keychain holds a session; later failures publish a
   * status and resolve. Only an outage is retried, and none of these opens the browser.
   */
  async start({ replaceStored = false, restartOnly = false }: StartOptions = {}): Promise<void> {
    this.running = true;
    // Permissions are local, so they are checked whatever the link does (a second start leaves the poll running).
    this.permissions.start();
    // Whether the Keychain holds a bridge session to retry from.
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
      // A stop() that landed meanwhile returned without this link, so close it here.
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

  /** "Sign In…": signs in through the browser, replacing whatever unusable item the Keychain holds. */
  signIn(): Promise<void> {
    return this.start({ replaceStored: true });
  }

  /**
   * "Unlock Keychain…": runs the held refresh if a link is open, otherwise restarts from the Keychain. Either way it is
   * one Keychain read (so macOS shows its unlock prompt) and never opens the browser.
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

  /** "Reset Cloud Copy…": asks to confirm, then resets (see LinkedSync.reset). */
  resetCloudCopy(): Promise<void> {
    return this.messageSync.reset();
  }

  /** While signing in, opens the same sign-in page once more; finishing on either page completes the sign-in. */
  async reopenSignIn(): Promise<void> {
    if (this.pendingSignInPage === undefined) return;
    await this.options.openBrowser(this.pendingSignInPage);
  }

  /**
   * Closes the link and ends the refresh schedule, waiting for a refresh in progress. A start in progress is not
   * waited for; it closes any link it opens.
   */
  async stop(): Promise<void> {
    // Cleared first, so a start, refresh or retry still in progress schedules nothing.
    this.running = false;
    clearTimeout(this.refreshTimer);
    await this.refreshing;
    this.ownerTimezone?.stop();
    await Promise.all([this.messageSync.stop(), this.sender?.stop(), this.permissions.stop()]);
    // No bridge call is made once stopped (a popover panel opened after stop finds no token).
    this.accessToken = undefined;
    await this.closeLink();
  }

  /**
   * Exits 0 so the LaunchAgent's KeepAlive leaves the app quit. The Keychain item stays, so the next start relinks
   * without the browser.
   */
  async quit(): Promise<void> {
    try {
      await this.stop();
    } finally {
      this.options.exit(0);
    }
  }

  // Logs one line (quoting nothing of the Keychain item or `security`'s output). A failure before the Keychain holds a
  // session rejects the start; after that, a bridge refusal ends the sign-in and anything else is retried as an outage.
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
      // Only a sign-in that opened its page publishes Signed out here; earlier failures publish nothing.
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

  // One timer serves both refresh and retry, so stop() cancels either the same way.
  private refreshAfter(delayMs: number): void {
    if (!this.running) return;
    this.refreshTimer = setTimeout(() => void this.refreshNow(), delayMs);
  }

  // Any armed refresh is dropped: this one arms the next as it ends.
  private refreshNow(): Promise<void> {
    clearTimeout(this.refreshTimer);
    this.refreshing = this.refreshSession();
    return this.refreshing;
  }

  // A restart that got no answer has no link yet, so the retry that succeeds opens it.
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
      this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      logger.error(failureLine('refreshing the bridge session', error));
      await this.afterFailedRefresh(error);
    } finally {
      this.refreshing = undefined;
    }
  }

  // A locked keychain schedules nothing: only "Unlock Keychain…" refreshes again, never from memory, since the rotated
  // refresh token could not be saved. Any failure that is not a refusal or a mismatch is retried as an outage.
  private async afterFailedRefresh(error: unknown): Promise<void> {
    const unusable = unusableCredentialState(error);
    if (unusable === 'keychainLocked') this.holdUntilUnlocked();
    else if (unusable === 'signedOut') await this.endSignIn({ state: 'signedOut' });
    else if (isBridgeRefusal(error)) await this.endSignIn({ state: 'signedOut', reason: 'bridgeEnded' });
    else if (error instanceof ApiVersionMismatchError) await this.holdAtApiMismatch(error);
    else this.retryAfterOutage();
  }

  // Never opens the browser. When the bridge ended the sign-in, the whole Keychain item goes (a revoked registration
  // cannot be reused), so "Sign In…" registers again.
  private async endSignIn(status: SignedOutStatus): Promise<void> {
    await this.closeLink();
    if (status.reason === 'bridgeEnded') await this.forgetCredential();
    if (this.running) this.updateStatus(status);
  }

  /** Signs out after this Mac's own registration was revoked from the Connected Apps panel. */
  async endRevokedSignIn(): Promise<void> {
    // Let a refresh in progress settle first, so tokens the revoke already killed cannot open a link afterwards.
    await this.refreshing;
    await this.endSignIn({ state: 'signedOut', reason: 'bridgeEnded' });
  }

  // A failed delete is logged (exit status only) and the sign-out goes on.
  private async forgetCredential(): Promise<void> {
    try {
      await this.keychain.delete();
    } catch (error) {
      this.options.logger.error(failureLine('deleting the Keychain item', error));
    }
  }

  private holdUntilUnlocked(): void {
    if (this.running) this.updateStatus({ state: 'keychainLocked' });
  }

  private async closeLink(): Promise<void> {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    const link = this.link;
    this.link = undefined;
    await link?.close();
  }

  private async holdAtApiMismatch(error: ApiVersionMismatchError): Promise<void> {
    if (this.running) this.updateStatus(apiMismatchStatus(error));
    await this.closeLink();
  }

  // Published only when the outage kind changes, so a retry that fails the same way leaves the menu as it is.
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

  private publishLinked(): void {
    this.updateStatus({ state: 'linked', host: this.options.bridge.baseUrl.host });
    this.options.logger.info('linked');
    this.messageSync.start();
    void this.sendPause.refresh();
    this.sender?.start();
    this.ownerTimezone?.start();
  }

  // An API mismatch on any call holds the app at that status.
  private async syncCall<T>(request: (call: BridgeCallOptions) => Promise<T>): Promise<T> {
    const accessToken = this.accessToken;
    if (accessToken === undefined) throw new Error('not linked');
    return this.withRenewedSession(accessToken, (token) => request(this.bridgeCall(token))).catch((error: unknown) => {
      if (error instanceof ApiVersionMismatchError) {
        void this.holdAtApiMismatch(error).catch((closeError: unknown) => this.options.logger.error(failureLine('closing the link', closeError)));
      }
      throw error;
    });
  }

  // On a 401 while linked, refreshes (or awaits the refresh in progress) and retries the call once with the new token.
  // If the refresh fails, the call's refusal stands.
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

  private bridgeCall(accessToken: string): BridgeCallOptions {
    const { bridge, fetch, apiVersion } = this.options;
    return { bridge, accessToken, fetch, apiVersion };
  }

  // The access token is kept only while linked.
  private isRunningLinked(): boolean {
    return this.running && this.accessToken !== undefined;
  }

  // Only a browser sign-in says "Signing in…": a restart from the Keychain publishes nothing until it links or fails.
  private async openSignInPage(url: URL): Promise<void> {
    this.pendingSignInPage = url;
    this.updateStatus({ state: 'signingIn' });
    await this.options.openBrowser(url);
  }

  // Leaving Linked drops the access token, stops everything that runs while linked, and forgets the send pause.
  private updateStatus(status: AppStatus): void {
    if (status.state !== 'linked') {
      this.accessToken = undefined;
      void this.messageSync.stop();
      void this.sender?.stop();
      this.ownerTimezone?.stop();
      this.sendPause.clear();
    }
    this.latest = status;
    for (const listener of this.listeners) listener(status);
  }

  private publishOutboxChange(change: OutboxChange): void {
    this.sender?.notice(change);
    for (const listener of this.outboxListeners) listener(change);
  }
}
