// The app's core, with Electron kept at the edge (main.ts): start the bridge session (signing in through the
// browser only when the Keychain holds no credential), open the link, refresh the bridge session before each
// access token expires, quit, and publish the status the menu shows. The status is a latest-value snapshot
// with listeners (the spike echo app's updateStatus/send); the link's open send requests and their changes
// are passed through as they arrive.
import type { StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { refreshStoredSession, startSession } from './bridge-auth.js';
import type { BridgeTarget } from './bridge.js';
import { Keychain, type KeychainOptions } from './keychain.js';
import { openLink, type Link, type OutboxChange } from './link.js';
import { failureLine, type Logger } from './logger.js';

// 'signedOut' follows a browser sign-in that failed or timed out after opening the sign-in page; its menu offers
// "Sign In…", which starts again. A failure before the page opens, like a failed restart from the Keychain,
// publishes nothing.
export type AppStatus = { state: 'signedOut' } | { state: 'signingIn' } | { state: 'linked'; host: string };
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
};
/** An open send request's fields as the bridge stores them (D03 outbox); `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;
type StatusListener = (status: AppStatus) => void;
type OutboxListener = (change: OutboxChange) => void;

const NO_SEND_REQUESTS: ReadonlyMap<string, SendRequestFields> = new Map();
// Refresh halfway through each access token's lifetime, counted from when the session call returned them: well before expiry
// for production's hour, and for the emulator's 5 s tokens still 1.5 s ahead of the earliest exp the bridge can
// give (its exp counts whole seconds from issue, so a 5 s token may expire 4 s after it arrives). A revoked
// session is then caught promptly and the refresh token keeps rotating.
const REFRESH_AT_LIFETIME_FRACTION = 1 / 2;
// How long the owner has to finish a browser sign-in before it ends (no design doc fixes a value).
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1_000;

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
  // The next bridge-session refresh while linked, and the refresh in progress, if any (stop waits for it).
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshing: Promise<void> | undefined;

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
   */
  async start(): Promise<void> {
    const { bridge, logger } = this.options;
    const tokens = await this.startSession();
    const receivedAtMs = Date.now();
    this.link = await openLink({ bridge, accessToken: tokens.access_token, logger, onChange: (change) => this.publishOutboxChange(change) });
    this.updateStatus({ state: 'linked', host: bridge.baseUrl.host });
    logger.info('linked');
    this.scheduleRefresh(tokens, receivedAtMs);
  }

  /** While signing in, opens the same sign-in page once more; finishing on either page completes the sign-in. */
  async reopenSignIn(): Promise<void> {
    if (this.pendingSignInPage === undefined) return;
    await this.options.openBrowser(this.pendingSignInPage);
  }

  /** Closes the link; no bridge-session refresh runs after this resolves. */
  async stop(): Promise<void> {
    const link = this.link;
    // Unlinked first, so a refresh still in progress does not schedule another.
    this.link = undefined;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    await this.refreshing;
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

  private async startSession(): Promise<StoredOAuthTokens> {
    const { bridge, logger, signInTimeoutMs = SIGN_IN_TIMEOUT_MS } = this.options;
    try {
      return await startSession({
        baseUrl: bridge.baseUrl,
        keychain: this.keychain,
        openBrowser: (url) => this.openSignInPage(url),
        logger,
        signInTimeoutMs,
      });
    } catch (error) {
      // Only a browser sign-in that opened its page leaves one pending; a failure before the page opens, like a
      // failed restart from the Keychain, publishes nothing.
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
    const delayMs = refreshDelayMs({ expiresInS: expires_in, receivedAtMs, nowMs: Date.now() });
    this.refreshTimer = setTimeout(() => {
      this.refreshing = this.refreshSession();
    }, delayMs);
  }

  // A failed refresh is only logged for now; the app keeps its link (needs-attention handling is a later slice).
  private async refreshSession(): Promise<void> {
    const { bridge, logger } = this.options;
    try {
      const tokens = await refreshStoredSession({ baseUrl: bridge.baseUrl, keychain: this.keychain, logger });
      const receivedAtMs = Date.now();
      if (this.link) this.scheduleRefresh(tokens, receivedAtMs);
    } catch (error) {
      logger.error(failureLine('refreshing the bridge session', error));
    } finally {
      this.refreshing = undefined;
    }
  }

  // Only a browser sign-in says "Signing in…": a restart from the Keychain publishes nothing until Linked.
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
