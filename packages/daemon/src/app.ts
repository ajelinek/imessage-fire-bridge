// The app's core, with Electron kept at the edge (main.ts): sign in, open the link, and publish the status the
// menu shows. The status is a latest-value snapshot with listeners (the spike echo app's updateStatus/send); the
// link's open send requests and their changes are passed through as they arrive.
import type { StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { signIn } from './bridge-auth.js';
import type { BridgeTarget } from './bridge.js';
import { Keychain, type KeychainOptions } from './keychain.js';
import { openLink, type Link, type OutboxChange } from './link.js';
import type { Logger } from './logger.js';

export type AppStatus = { state: 'signingIn' } | { state: 'linked'; host: string };
export type AppOptions = {
  bridge: BridgeTarget;
  /** The Keychain to keep the credential in; production passes {} (the login keychain, the real `security`). */
  keychain: Omit<KeychainOptions, 'account'>;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
};
/** An open send request's fields as the bridge stores them (D03 outbox); `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;
type StatusListener = (status: AppStatus) => void;
type OutboxListener = (change: OutboxChange) => void;

const NO_SEND_REQUESTS: ReadonlyMap<string, SendRequestFields> = new Map();

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
  private readonly outboxListeners = new Set<OutboxListener>();
  private latest: AppStatus | undefined;
  private link: Link | undefined;
  // The sign-in page opened for the sign-in in progress (set only while signing in); memory only, since it
  // carries the PKCE challenge.
  private pendingSignInPage: URL | undefined;

  constructor(private readonly options: AppOptions) {
    // One item per bridge: the account is the bridge's host.
    this.keychain = new Keychain({ ...options.keychain, account: options.bridge.baseUrl.host });
  }

  /** The last status published, or undefined before start(). */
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

  /** First launch: sign in through the browser, then open the live link. */
  async start(): Promise<void> {
    const { bridge, logger } = this.options;
    this.updateStatus({ state: 'signingIn' });
    const tokens = await this.signIn();
    this.link = await openLink({ bridge, accessToken: tokens.access_token, logger, onChange: (change) => this.publishOutboxChange(change) });
    this.updateStatus({ state: 'linked', host: bridge.baseUrl.host });
    logger.info('linked');
  }

  /** While signing in, opens the same sign-in page once more; finishing on either page completes the sign-in. */
  async reopenSignIn(): Promise<void> {
    if (this.pendingSignInPage === undefined) return;
    await this.options.openBrowser(this.pendingSignInPage);
  }

  async stop(): Promise<void> {
    await this.link?.close();
    this.link = undefined;
  }

  private async signIn(): Promise<StoredOAuthTokens> {
    const { bridge, logger } = this.options;
    try {
      return await signIn({ baseUrl: bridge.baseUrl, keychain: this.keychain, openBrowser: (url) => this.openSignInPage(url), logger });
    } finally {
      // The page is only good while its sign-in's return address is open.
      this.pendingSignInPage = undefined;
    }
  }

  private async openSignInPage(url: URL): Promise<void> {
    this.pendingSignInPage = url;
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
