// The app's core, with Electron kept at the edge (main.ts): start the bridge session (signing in through the browser
// only when the Keychain holds no bridge session, or when the owner chooses Sign In…), open the link, refresh the bridge
// session before each access token expires (retrying, as a restart does, while the network or the bridge is down, and
// holding it while the keychain is locked), sign out when the bridge ends the sign-in, quit, publish the status the menu
// shows, and while linked, sync the Mac's messages to the bridge and rebuild its copy (F005-F007). Split out: the status
// (app-status.ts), the options (app-options.ts), the connected apps (F004, connected-apps-section.ts), the sync with its
// cloud-copy view, rebuild and schedule (F007) and captioning choice (F008, linked-sync.ts), and the one-alert gate they
// share (alert-gate.ts), (F012) the sender of the queued texts (sender.ts), and (F016) the owner's time zone kept in step
// with the bridge (owner-timezone.ts). The status is a latest-value snapshot with listeners; the link's open send requests
// and their changes pass through, and to the sender. F017: the tray popover's panels make their bridge calls through
// callBridge, as the sync and the sender do. F019: whether every send is paused is held by sendPause (send-pause.ts),
// read on becoming linked and cleared on leaving; the sender holds every send while it says paused, and resumes on its
// change to not paused. F023: the sync's health and the unseen failed sends (failed-sends.ts) pass through for the
// menu-bar status (status-view.ts). F024: the permissions check (permissions.ts) polls from start() until stop(), in
// every state, and its lost permission is the status's first attention source.
import type { StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { AlertGate } from './alert-gate.js';
import { OUTAGE_RETRY_DELAY_MS, SIGN_IN_TIMEOUT_MS, type AppOptions, type SendRequestFields } from './app-options.js';
import { apiMismatchStatus, heldStartStatus, isBridgeRefusal, isExpiredSession, unusableCredentialState, type AppStatus, type SignedOutStatus } from './app-status.js';
import { refreshStoredSession, startSession, type SignInOptions } from './bridge-auth.js';
import { ConnectedAppsSection } from './connected-apps-section.js';
import type { ConnectedApp, ConnectedAppsView } from './connected-apps.js';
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

// The status and the options live in their own modules; importers keep taking them from here.
export type { AppStatus } from './app-status.js';
export type { AppOptions, SendRequestFields } from './app-options.js';

type StatusListener = (status: AppStatus) => void;
type OutboxListener = (change: OutboxChange) => void;
type StartOptions = Pick<SignInOptions, 'replaceStored' | 'restartOnly'>;

const NO_SEND_REQUESTS: ReadonlyMap<string, SendRequestFields> = new Map();
// Refresh halfway through each access token's lifetime, counted from when the session call returned them: well before expiry
// for production's hour, and for the emulator's 5 s tokens still 1.5 s ahead of the earliest exp the bridge can
// give (its exp counts whole seconds from issue, so a 5 s token may expire 4 s after it arrives). A revoked
// session is then caught promptly and the refresh token keeps rotating.
const REFRESH_AT_LIFETIME_FRACTION = 1 / 2;

/** When the next refresh is due, in ms from now: partway through the lifetime of tokens received at `receivedAtMs`, never negative. */
export function refreshDelayMs({ expiresInS, receivedAtMs, nowMs }: { expiresInS: number; receivedAtMs: number; nowMs: number }): number {
  return Math.max(0, receivedAtMs + expiresInS * 1_000 * REFRESH_AT_LIFETIME_FRACTION - nowMs);
}

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
  private readonly outboxListeners = new Set<OutboxListener>();
  private latest: AppStatus | undefined;
  // While linked only: the latest bridge access token (memory only, never logged); and the menu's connected apps.
  private accessToken: string | undefined;
  private readonly connectedAppsSection: ConnectedAppsSection;
  private link: Link | undefined;
  // The message sync while linked, its cloud-copy view (also outside Linked) and the rebuild schedule (linked-sync.ts).
  private readonly messageSync: LinkedSync;
  // The sender of the queued texts while linked (F012), only with message sync's chat.db.
  private readonly sender: Sender | undefined;
  // The owner's time zone kept in step with the bridge's while linked (F016), when the options ask for it.
  private readonly ownerTimezone: OwnerTimezoneSync | undefined;
  /** Whether every send is paused (F019): the app's one owner of it, read by the menu, the sender and the popover. */
  readonly sendPause: SendPause;
  /** Whether a failed send is unseen in History (F023), acknowledged on this Mac. */
  readonly failedSends: FailedSends;
  /** What macOS allows the app (F024): checked from start() until stop(), and on the Permissions panel's ask. */
  readonly permissions: PermissionCheck;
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
    const alerts = new AlertGate(options.confirm);
    this.connectedAppsSection = new ConnectedAppsSection({
      ...options,
      alerts,
      call: (accessToken, request) => this.withRenewedSession(accessToken, (token) => request(this.bridgeCall(token))),
      accessToken: () => this.accessToken,
      isLinked: () => this.running && this.latest?.state === 'linked',
      endRevokedSignIn: () => this.endRevokedSignIn(),
    });
    this.messageSync = new LinkedSync({ ...options, alerts, bridgeUrl: options.bridge.baseUrl, syncCall: (request) => this.syncCall(request) });
    const { messageSync, send, logger } = options;
    this.sendPause = new SendPause({ logger, call: (request) => this.syncCall(request) });
    this.failedSends = new FailedSends({ userDataDir: messageSync?.userDataDir, bridgeUrl: options.bridge.baseUrl });
    const { permissions } = options;
    this.permissions = new PermissionCheck(permissions && { messagesDir: messageSync?.messagesDir, userDataDir: messageSync?.userDataDir, ...permissions });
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
    return this.connectedAppsSection.view;
  }

  /** The ids of the connected apps whose revoke is in flight; the menu shows their rows as revoking. */
  get revoking(): ReadonlySet<string> {
    return this.connectedAppsSection.revoking;
  }

  /** What the menu's cloud-copy line shows (F007): see LinkedSync.cloudCopy, also outside Linked (TS014). */
  get cloudCopy(): CloudCopyView | undefined {
    return this.messageSync.cloudCopy;
  }

  /** The rebuild schedule kept on this Mac (F007): the owner's choice, saved at once; none without message sync. */
  get rebuildSchedule(): LinkedSync['schedule'] {
    return this.messageSync.schedule;
  }

  /** The owner's captioning choice kept on this Mac (F008): saved at once; none without message sync. */
  get captioning(): LinkedSync['captioning'] {
    return this.messageSync.captioning;
  }

  /** The running sync's health (F023): its last confirmed pass and whether it fails persistently; none while none runs. */
  get syncHealth(): LinkedSync['health'] {
    return this.messageSync.health;
  }

  /** Each change to the sync's health, and the sync stopping (F023). */
  onSyncHealth(listener: () => void): () => void {
    return this.messageSync.onHealth(listener);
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
  onConnectedApps(listener: (view: ConnectedAppsView) => void): () => void {
    return this.connectedAppsSection.onChange(listener);
  }

  /** Each change to the cloud-copy view while linked (F007). */
  onCloudCopy(listener: (view: CloudCopyView) => void): () => void {
    return this.messageSync.onChange(listener);
  }

  /** Each change to the open send requests, in the order it happened, while linked. */
  onOutboxChange(listener: OutboxListener): () => void {
    this.outboxListeners.add(listener);
    return () => this.outboxListeners.delete(listener);
  }

  /**
   * Makes a bridge call (F017: a tray popover panel's) as the sync and sender make theirs: rejects as not linked while
   * unlinked, renews an expired bridge session, and holds the app at an API mismatch.
   */
  callBridge<T>(request: (call: BridgeCallOptions) => Promise<T>): Promise<T> {
    return this.syncCall(request);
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
    // F024: permissions are local, so they are checked whatever the link does (a start again leaves the poll running).
    this.permissions.start();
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
    this.connectedAppsSection.refresh();
  }

  /**
   * The owner chose "Revoke…" on a connected app's row: asks to confirm, and on Revoke revokes it on the bridge; a
   * failed revoke is not tried again, and an alert says why (see ConnectedAppsSection.revoke).
   */
  revoke(app: ConnectedApp): Promise<void> {
    return this.connectedAppsSection.revoke(app);
  }

  /** The owner chose "Rebuild Cloud Copy…" (F007): asks to confirm, and on Rebuild rebuilds (see LinkedSync.rebuild). */
  rebuild(): Promise<void> {
    return this.messageSync.rebuild();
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
    await this.refreshing;
    this.ownerTimezone?.stop();
    await Promise.all([this.messageSync.stop(), this.sender?.stop(), this.permissions.stop()]);
    // Nothing fetches the connected apps once stopped (a menu opened after stop finds no token).
    this.accessToken = undefined;
    await this.closeLink();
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
    this.refreshTimer = setTimeout(() => void this.refreshNow(), delayMs);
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
    this.connectedAppsSection.showLoading();
    this.updateStatus({ state: 'linked', host: this.options.bridge.baseUrl.host });
    this.options.logger.info('linked');
    this.connectedAppsSection.load();
    this.messageSync.start();
    void this.sendPause.refresh();
    this.sender?.start();
    this.ownerTimezone?.start();
  }

  // Each sync call (push or wipe) and send call (F012) renews an expired bridge session as the app's other bridge calls do.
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

  // Only a browser sign-in says "Signing in…": a restart from the Keychain publishes nothing until it links or fails.
  private async openSignInPage(url: URL): Promise<void> {
    this.pendingSignInPage = url;
    this.updateStatus({ state: 'signingIn' });
    await this.options.openBrowser(url);
  }

  // Leaving Linked drops the connected-apps view and the access token kept for it, stops the message sync, the sender and
  // the owner's time zone sync, and (F019) forgets whether sending is paused.
  private updateStatus(status: AppStatus): void {
    if (status.state !== 'linked') {
      this.connectedAppsSection.clear();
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
