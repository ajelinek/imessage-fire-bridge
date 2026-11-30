// The app's core, with Electron kept at the edge (main.ts): start the bridge session (signing in through the
// browser only when the Keychain holds no credential), open the link, refresh the bridge session before each
// access token expires (retrying, as a restart does, while the network or the bridge is down, and holding it while the
// keychain is locked), quit, and publish the status the menu shows.
// The status is a latest-value snapshot with listeners (the spike echo app's updateStatus/send); the link's
// open send requests and their changes are passed through as they arrive.
import type { FetchLike, StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { NoStoredSessionError, refreshStoredSession, startSession, UnreadableCredentialError, type SignInOptions } from './bridge-auth.js';
import type { BridgeTarget } from './bridge.js';
import { Keychain, KeychainLockedError, type KeychainOptions } from './keychain.js';
import { openLink, type Link, type OutboxChange } from './link.js';
import { failureLine, type Logger } from './logger.js';

// 'signedOut' follows a browser sign-in that failed or timed out after opening the sign-in page, a start whose
// Keychain item is not a readable bridge credential, or, with no link open, an "Unlock Keychain…" that finds no
// bridge session in the Keychain; its menu offers "Sign In…", which starts again (signing in over such an item). A
// failure before the page opens, like a restart from the Keychain that the bridge refused, publishes nothing.
// 'keychainLocked' follows a start or a bridge-session refresh whose Keychain read was refused because the keychain
// is locked; its menu offers "Unlock Keychain…", which starts again only as a restart (never through the browser), or
// with a link open runs the held refresh once, and nothing reads the Keychain again on its own. None of these
// failures writes to the Keychain. 'networkDown' and 'bridgeUnreachable' are an outage: a restart from the Keychain
// or a linked app's bridge-session refresh got no answer from the bridge (with the Mac offline, or online) and no
// retry has succeeded since. The credential, and the link if one is open, stay, and the bridge session is retried,
// however later retries fail, until one succeeds (Linked). The menu also has copy for a 'signedOut' whose sign-in the
// bridge ended (reason 'bridgeEnded': revoked, or expired) and for an 'apiMismatch' between the app's and the
// bridge's API versions; nothing here publishes either yet.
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
  /** The fetch for every call to the bridge's public address (not Firebase's traffic); the global fetch when omitted. */
  fetch?: FetchLike;
  /**
   * Whether the Mac has a network, asked only to name an outage (network down, or bridge unreachable); production
   * passes Electron's net.isOnline, and the Mac counts as online when it is omitted.
   */
  isOnline?: () => boolean;
};
/** An open send request's fields as the bridge stores them (D03 outbox); `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;
type StatusListener = (status: AppStatus) => void;
type OutboxListener = (change: OutboxChange) => void;
type StartOptions = Pick<SignInOptions, 'replaceUnreadable' | 'restartOnly'>;
/** The status a start publishes when the credential the Keychain holds cannot be used. */
type UnusableCredentialState = Extract<AppStatus['state'], 'keychainLocked' | 'signedOut'>;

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
// Node's fetch rejects with a TypeError of this message when no HTTP answer came back (a refused, reset or
// unresolvable connection; the socket error is its cause). A refresh rejects with that error whichever of its
// bridge calls got no answer: bridge-auth rethrows it unchanged, even where the OAuth client swallows it.
const NO_ANSWER_MESSAGE = 'fetch failed';

/** When the next refresh is due, in ms from now: partway through the lifetime of tokens received at `receivedAtMs`, never negative. */
export function refreshDelayMs({ expiresInS, receivedAtMs, nowMs }: { expiresInS: number; receivedAtMs: number; nowMs: number }): number {
  return Math.max(0, receivedAtMs + expiresInS * 1_000 * REFRESH_AT_LIFETIME_FRACTION - nowMs);
}

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
  private readonly outboxListeners = new Set<OutboxListener>();
  private latest: AppStatus | undefined;
  private link: Link | undefined;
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

  /** The last status published, or undefined until the browser sign-in begins or the link opens. */
  get status(): AppStatus | undefined {
    return this.latest;
  }

  /** The Firebase user the link is signed in as, or null while unlinked. */
  get firebaseUser(): User | null {
    return this.link?.auth.currentUser ?? null;
  }

  /** The open send requests the link holds, by requestId; empty while unlinked. */
  get openSendRequests(): ReadonlyMap<string, SendRequestFields> {
    return this.link?.outbox ?? NO_SEND_REQUESTS;
  }

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
   * A restart that gets no answer from the bridge publishes the outage and resolves, and is retried until it links.
   * A start whose stored credential cannot be used (the Keychain read refused as locked, an item that is not a
   * readable bridge credential, or with `restartOnly`, no bridge session at all) publishes Keychain locked or Signed
   * out and resolves, with no browser and no retry.
   */
  async start({ replaceUnreadable = false, restartOnly = false }: StartOptions = {}): Promise<void> {
    this.running = true;
    let fromKeychain = false;
    try {
      const tokens = await this.startSession({
        onRestart: () => {
          fromKeychain = true;
        },
        replaceUnreadable,
        restartOnly,
      });
      const receivedAtMs = Date.now();
      const link = await this.openLiveLink(tokens);
      // A stop() that landed meanwhile has returned without this link: close it here, so nothing stays linked.
      if (!this.running) {
        await link.close();
        return;
      }
      this.link = link;
      this.publishLinked();
      this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      this.afterFailedStart(error, fromKeychain);
    }
  }

  /** The owner chose "Sign In…": starts again, signing in through the browser over an item that is not a readable bridge credential. */
  signIn(): Promise<void> {
    return this.start({ replaceUnreadable: true });
  }

  /**
   * The owner chose "Unlock Keychain…": with a link open, runs the refresh the locked keychain held (one read, so macOS
   * shows its unlock prompt), which resumes the refresh schedule once it succeeds. Otherwise restarts from the Keychain
   * (also one read), and with no bridge session there, publishes Signed out without opening the browser. A call while
   * that refresh or start is still in progress does nothing.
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

  // A start whose stored credential cannot be used, or whose restart got no answer from the bridge, logs why (one line,
  // quoting nothing of the item or of `security`'s output) and says so in the menu; any other failure rejects the start.
  // Once stopped (even mid-start), the menu is left as it is, as an outage retry leaves it.
  private afterFailedStart(error: unknown, fromKeychain: boolean): void {
    const unusable = unusableCredentialState(error);
    if (!unusable && !(fromKeychain && isNoAnswer(error))) throw error;
    this.options.logger.error(failureLine('starting the bridge session', error));
    if (!unusable) this.retryAfterOutage();
    else if (this.running) this.updateStatus({ state: unusable });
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
      // nothing here (a restart that got no answer, or a stored credential that cannot be used, publishes in start).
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

  // Runs a bridge-session refresh (or outage retry) now, as the one in progress that stop() waits for.
  private refreshNow(): Promise<void> {
    this.refreshing = this.refreshSession();
    return this.refreshing;
  }

  // A refresh that gets no answer from the bridge (at discovery or at the token request) keeps the credential and
  // the link and is retried. A restart that got none has no link yet: the retry opens it once the refresh succeeds.
  // During an outage, a retry that fails for any reason is retried too, so the menu's "Retrying…" stays true. A
  // Keychain read refused because the keychain is locked keeps them too, even during an outage, but publishes Keychain
  // locked and schedules nothing: only "Unlock Keychain…" refreshes again (never from memory, since the rotated
  // refresh token could not be saved). The first refresh that succeeds makes the app Linked. Any other failure while
  // Linked, or of the held refresh "Unlock Keychain…" runs with a link open (which stays Keychain locked, with
  // nothing scheduled, until a linked app can sign out), is only logged for now.
  private async refreshSession(): Promise<void> {
    const { bridge, logger, fetch } = this.options;
    try {
      const tokens = await refreshStoredSession({ baseUrl: bridge.baseUrl, keychain: this.keychain, logger, fetch });
      const receivedAtMs = Date.now();
      if (this.running && !this.link) this.link = await this.openLiveLink(tokens);
      if (!this.running) return;
      if (this.latest?.state !== 'linked') this.publishLinked();
      this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      logger.error(failureLine('refreshing the bridge session', error));
      if (error instanceof KeychainLockedError) this.holdUntilUnlocked();
      else if (isNoAnswer(error) || this.inOutage()) this.retryAfterOutage();
    } finally {
      this.refreshing = undefined;
    }
  }

  // The keychain is locked: publish so, and arm nothing. Once stopped (even mid-refresh), the menu is left as it is.
  private holdUntilUnlocked(): void {
    if (this.running) this.updateStatus({ state: 'keychainLocked' });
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

  private inOutage(): boolean {
    return this.latest?.state === 'networkDown' || this.latest?.state === 'bridgeUnreachable';
  }

  private openLiveLink({ access_token }: StoredOAuthTokens): Promise<Link> {
    const { bridge, logger, fetch } = this.options;
    return openLink({ bridge, accessToken: access_token, logger, fetch, onChange: (change) => this.publishOutboxChange(change) });
  }

  private publishLinked(): void {
    this.updateStatus({ state: 'linked', host: this.options.bridge.baseUrl.host });
    this.options.logger.info('linked');
  }

  // Only a browser sign-in says "Signing in…": a restart from the Keychain publishes nothing until Linked, or until
  // it gets no answer from the bridge (an outage).
  private async openSignInPage(url: URL): Promise<void> {
    this.pendingSignInPage = url;
    this.updateStatus({ state: 'signingIn' });
    await this.options.openBrowser(url);
  }

  private updateStatus(status: AppStatus): void {
    this.latest = status;
    for (const listener of this.listeners) listener(status);
  }

  private publishOutboxChange(change: OutboxChange): void {
    for (const listener of this.outboxListeners) listener(change);
  }
}

/** Whether a bridge call failed with no HTTP answer at all (the bridge is unreachable), not a refusal the bridge sent. */
function isNoAnswer(error: unknown): boolean {
  return error instanceof TypeError && error.message === NO_ANSWER_MESSAGE;
}

/** The status for a start whose stored credential cannot be used, or undefined when the failure is another. */
function unusableCredentialState(error: unknown): UnusableCredentialState | undefined {
  if (error instanceof KeychainLockedError) return 'keychainLocked';
  if (error instanceof UnreadableCredentialError || error instanceof NoStoredSessionError) return 'signedOut';
  return undefined;
}
