// The app's core, with Electron kept at the edge (main.ts): sign in, open the link, and publish the status the
// menu shows. The status is a latest-value snapshot with listeners (the spike echo app's updateStatus/send).
import type { StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { User } from 'firebase/auth';
import { signIn } from './bridge-auth.js';
import type { BridgeTarget } from './bridge.js';
import { Keychain, type KeychainOptions } from './keychain.js';
import { openLink, type Link } from './link.js';
import type { Logger } from './logger.js';

export type AppStatus = { state: 'signingIn' } | { state: 'linked'; host: string };
export type AppOptions = {
  bridge: BridgeTarget;
  /** The Keychain to keep the credential in; production passes {} (the login keychain, the real `security`). */
  keychain: Omit<KeychainOptions, 'account'>;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
};
type StatusListener = (status: AppStatus) => void;

export class BridgeApp {
  private readonly keychain: Keychain;
  private readonly listeners = new Set<StatusListener>();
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

  onStatus(listener: StatusListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** First launch: sign in through the browser, then open the live link. */
  async start(): Promise<void> {
    const { bridge, logger } = this.options;
    this.updateStatus({ state: 'signingIn' });
    const tokens = await this.signIn();
    this.link = await openLink({ bridge, accessToken: tokens.access_token, logger });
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
}
