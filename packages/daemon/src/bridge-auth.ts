// Signing the app in to the bridge (D05 native-app OAuth), adapted from the spike's oauth-daemon onto the v2
// OAuth client: discovery, DCR as a public client, PKCE, the browser sign-in and an RFC 8252 loopback
// redirect on an OS-assigned port; a restart refreshes the stored tokens instead, with no browser. No MCP
// connection: the app asks for the bridge's base-URL audience, the one /firebase-token accepts. The
// registration and tokens live only in the Keychain; discovery state stays in memory (it is public metadata,
// and keeping it out leaves the item well inside security's line bound).
import { createServer } from 'node:http';
import {
  auth,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import type { Keychain } from './keychain.js';
import type { Logger } from './logger.js';

const APP_NAME = 'iMessage Fire Bridge for Mac';
// A refresh opens no loopback, but the client only stays on the interactive (authorization-code) flow with a
// redirect address; this one is never listened on, since that flow's browser step is refused (refuseBrowser).
const UNUSED_REDIRECT_URL = 'http://127.0.0.1/callback';

/** What the app keeps in its Keychain item. */
type StoredCredential = { clientInformation?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens };
export type SignInOptions = {
  baseUrl: URL;
  keychain: Keychain;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** How long a browser sign-in waits for the owner to finish before it fails and closes its return address. */
  signInTimeoutMs: number;
};
/** A refresh never opens the browser. */
export type RefreshOptions = Omit<SignInOptions, 'openBrowser' | 'signInTimeoutMs'>;
/** The authorization response the browser brought back: the code, and the issuer that sent it (RFC 9207). */
type Callback = { authorizationCode: string; iss: string | undefined };
type Loopback = { redirectUrl: string; callback: Promise<Callback>; close: () => Promise<void> };

/**
 * Starts the app's bridge session and returns its tokens. With a registration and tokens in the Keychain (a
 * restart) it refreshes them without the browser; otherwise it signs in through the browser, registering first
 * when the Keychain holds no registration.
 */
export async function startSession(options: SignInOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain);
  if (stored.clientInformation && stored.tokens) return refreshSession(options, stored);
  return signIn(options, stored);
}

/** While linked: refreshes the bridge session the Keychain holds, without the browser, and returns the rotated tokens (already saved). */
export async function refreshStoredSession(options: RefreshOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain);
  if (!stored.clientInformation || !stored.tokens) throw new Error('the Keychain holds no bridge session to refresh');
  return refreshSession(options, stored);
}

// The refreshed tokens are saved to the Keychain by the client (saveTokens). When the bridge no longer
// refreshes them, the client falls back to a new sign-in, whose browser step is refused rather than opened unasked.
async function refreshSession(options: RefreshOptions, stored: StoredCredential): Promise<StoredOAuthTokens> {
  const provider = new KeychainOAuthProvider({ ...options, openBrowser: refuseBrowser, redirectUrl: UNUSED_REDIRECT_URL }, stored);
  await auth(provider, { serverUrl: options.baseUrl });
  return issuedTokens(provider);
}

async function signIn(options: SignInOptions, stored: StoredCredential): Promise<StoredOAuthTokens> {
  const { baseUrl } = options;
  const loopback = await startLoopback(options.signInTimeoutMs);
  try {
    const provider = new KeychainOAuthProvider({ ...options, redirectUrl: loopback.redirectUrl }, stored);
    if ((await auth(provider, { serverUrl: baseUrl })) === 'REDIRECT') {
      const callback = await loopback.callback;
      await loopback.close();
      await auth(provider, { serverUrl: baseUrl, ...callback });
    }
    return issuedTokens(provider);
  } finally {
    await loopback.close();
  }
}

/** The item's credential; it holds only what KeychainOAuthProvider.save wrote. */
async function loadCredential(keychain: Keychain): Promise<StoredCredential> {
  const value = await keychain.read();
  if (value === undefined) return {};
  try {
    return JSON.parse(value) as StoredCredential;
  } catch {
    // JSON.parse's message quotes the item around the bad character, which can be part of a token.
    throw new Error('the Keychain item is not a readable bridge credential');
  }
}

function issuedTokens(provider: KeychainOAuthProvider): StoredOAuthTokens {
  const tokens = provider.tokens();
  if (!tokens) throw new Error('sign-in finished without tokens');
  return tokens;
}

function refuseBrowser(): never {
  throw new Error('the stored sign-in could not be refreshed; signing in again needs the browser');
}

type ProviderOptions = Omit<SignInOptions, 'signInTimeoutMs'> & { redirectUrl: string };

class KeychainOAuthProvider implements OAuthClientProvider {
  private verifier = '';
  private discovery: OAuthDiscoveryState | undefined;

  constructor(
    private readonly options: ProviderOptions,
    private stored: StoredCredential,
  ) {}

  get redirectUrl(): string {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: APP_NAME,
      redirect_uris: [this.options.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.stored.clientInformation;
  }

  async saveClientInformation(clientInformation: StoredOAuthClientInformation): Promise<void> {
    await this.save({ clientInformation });
    this.options.logger.info('registered with the bridge');
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.stored.tokens;
  }

  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    await this.save({ tokens });
    this.options.logger.info(`tokens saved (expires_in=${tokens.expires_in ?? '-'}s, refresh token: ${tokens.refresh_token ? 'yes' : 'no'})`);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    // The URL carries the client id and PKCE challenge, so only its origin and path are logged.
    this.options.logger.info(`opening the browser for sign-in: ${authorizationUrl.origin}${authorizationUrl.pathname}`);
    await this.options.openBrowser(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.verifier = codeVerifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }

  saveDiscoveryState(discoveryState: OAuthDiscoveryState): void {
    this.discovery = discoveryState;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovery;
  }

  // The bridge serves no protected-resource metadata for its base URL, so the audience is named here.
  validateResourceURL(): Promise<URL> {
    return Promise.resolve(this.options.baseUrl);
  }

  private async save(patch: StoredCredential): Promise<void> {
    this.stored = { ...this.stored, ...patch };
    await this.options.keychain.write(JSON.stringify(this.stored));
  }
}

// RFC 8252 loopback redirect on an OS-assigned port; the bridge accepts any port for 127.0.0.1. The callback
// fails once the timeout passes without one (the owner never finished in the browser); close ends the wait.
async function startLoopback(timeoutMs: number): Promise<Loopback> {
  let resolve: (callback: Callback) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const callback = new Promise<Callback>((onCallback, onError) => {
    resolve = onCallback;
    reject = onError;
  });
  callback.catch(() => {});
  const timer = setTimeout(() => reject(new Error(`the browser sign-in timed out after ${timeoutMs / 1_000} s`)), timeoutMs);
  // code-guard: ignore (adapted from the spike's oauth-daemon loopback, which stays frozen as reference code)
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const authorizationCode = url.searchParams.get('code');
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' }).end(error ? `Sign-in failed: ${error}` : 'Signed in. You can close this tab.');
    if (error) reject(new Error(`authorization failed: ${error}`));
    else if (authorizationCode) resolve({ authorizationCode, iss: url.searchParams.get('iss') ?? undefined });
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  function close(): Promise<void> {
    clearTimeout(timer);
    return closeServer(server);
  }
  return { redirectUrl: `http://127.0.0.1:${port}/callback`, callback, close };
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeAllConnections();
  return closed;
}
