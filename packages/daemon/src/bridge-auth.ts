// Native-app OAuth sign-in to the bridge (DCR public client, PKCE, RFC 8252 loopback); a restart refreshes without the
// browser. Security: the registration and tokens live only in the Keychain; discovery state stays in memory (public
// metadata, and it keeps the item well inside security's line bound).
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import {
  auth,
  type FetchLike,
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
// redirect address; this one is never listened on, since a refresh fails instead of opening the browser.
const UNUSED_REDIRECT_URL = 'http://127.0.0.1/callback';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const FOREIGN_CALLBACK_STATUS = 400;

type StoredCredential = { clientInformation?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens };
export type SignInOptions = {
  baseUrl: URL;
  keychain: Keychain;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** How long a browser sign-in waits for the owner before it fails and closes its return address. */
  signInTimeoutMs: number;
  fetch?: FetchLike;
  /** Called before any bridge call when the Keychain holds a session to refresh. */
  onRestart?: () => void;
  /**
   * "Sign In…": signs in through the browser and registers anew over an unreadable item or a leftover session (one
   * Signed out keeps only when the Keychain failed to delete it). A locked keychain still fails the start.
   */
  replaceStored?: boolean;
  /** "Unlock Keychain…": restart or nothing; no stored session fails with NoStoredSessionError, never opening the browser. */
  restartOnly?: boolean;
};
/** A refresh never opens the browser. */
export type RefreshOptions = Omit<SignInOptions, 'openBrowser' | 'signInTimeoutMs' | 'onRestart' | 'replaceStored' | 'restartOnly'>;

/** Its message quotes none of the item's value. */
export class UnreadableCredentialError extends Error {
  constructor() {
    super('the Keychain item is not a readable bridge credential');
    this.name = 'UnreadableCredentialError';
  }
}
export class NoStoredSessionError extends Error {
  constructor() {
    super('the Keychain holds no bridge session to refresh');
    this.name = 'NoStoredSessionError';
  }
}
/** `iss` is the issuer that sent the code (RFC 9207). */
type Callback = { authorizationCode: string; iss: string | undefined };
type Loopback = { redirectUrl: string; callback: Promise<Callback>; close: () => Promise<void> };

/** Refreshes a stored session without the browser; otherwise signs in through it, registering first if needed. */
export async function startSession(options: SignInOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain, options.replaceStored);
  // The item is read first so a locked keychain still fails the start; the new registration overwrites the leftover
  // session before the sign-in page opens.
  if (options.replaceStored && hasSession(stored)) return signIn(options, {});
  if (!hasSession(stored)) {
    if (options.restartOnly) throw new NoStoredSessionError();
    return signIn(options, stored);
  }
  options.onRestart?.();
  return refreshSession(options, stored);
}

/** While linked: refreshes the stored session without the browser; the rotated tokens are already saved. */
export async function refreshStoredSession(options: RefreshOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain);
  if (!hasSession(stored)) throw new NoStoredSessionError();
  return refreshSession(options, stored);
}

// On a server_error or non-OAuth failure the client falls back to a browser sign-in, which fails here rather than opens.
// A failed refresh rejects with the first unanswered call's own error, so the caller can tell an unreachable bridge
// from a refusal.
async function refreshSession(options: RefreshOptions, stored: StoredCredential): Promise<StoredOAuthTokens> {
  const bridgeFetch = options.fetch ?? fetch;
  let unanswered: { error: unknown } | undefined;
  let refusedStatus: number | undefined;
  function failInsteadOfOpeningBrowser(): never {
    throw new Error(
      refusedStatus === undefined ? 'the stored sign-in could not be refreshed' : `the bridge answered the refresh with HTTP ${refusedStatus}`,
    );
  }
  const provider = new KeychainOAuthProvider({ ...options, openBrowser: failInsteadOfOpeningBrowser, redirectUrl: UNUSED_REDIRECT_URL }, stored);
  async function fetchFn(url: string | URL, init?: RequestInit): Promise<Response> {
    try {
      const response = await bridgeFetch(url, init);
      // The refresh's only POST is the token request; discovery's 404s are GETs and are not its refusal.
      if (!response.ok && init?.method === 'POST') refusedStatus ??= response.status;
      return response;
    } catch (error) {
      unanswered ??= { error };
      throw error;
    }
  }
  try {
    await auth(provider, { serverUrl: options.baseUrl, fetchFn });
  } catch (error) {
    throw unanswered ? unanswered.error : error;
  }
  return issuedTokens(provider);
}

async function signIn(options: SignInOptions, stored: StoredCredential): Promise<StoredOAuthTokens> {
  async function openLoggedBrowser(authorizationUrl: URL): Promise<void> {
    if (!isBridgePage(authorizationUrl, options.baseUrl)) throw new Error(`refused to open a sign-in page outside the bridge: ${authorizationUrl.origin}`);
    // The URL carries the client id and PKCE challenge, so only its origin and path are logged.
    options.logger.info(`opening the browser for sign-in: ${authorizationUrl.origin}${authorizationUrl.pathname}`);
    await options.openBrowser(authorizationUrl);
  }
  const bridge = { serverUrl: options.baseUrl, fetchFn: options.fetch };
  const state = randomBytes(32).toString('base64url');
  const loopback = await startLoopback(options.signInTimeoutMs, state);
  try {
    const provider = new KeychainOAuthProvider({ ...options, openBrowser: openLoggedBrowser, redirectUrl: loopback.redirectUrl, state }, stored);
    if ((await auth(provider, bridge)) === 'REDIRECT') {
      const callback = await loopback.callback;
      await loopback.close();
      await auth(provider, { ...bridge, ...callback });
    }
    return issuedTokens(provider);
  } finally {
    await loopback.close();
  }
}

/** Only https pages on the bridge's own origin open, or its own http origin when that is this Mac (the emulator build). */
function isBridgePage(page: URL, baseUrl: URL): boolean {
  return page.origin === baseUrl.origin && (page.protocol === 'https:' || LOOPBACK_HOSTS.has(page.hostname));
}

/** An item that is not a JSON object is unreadable, and counts as none when `replaceUnreadable`. */
async function loadCredential(keychain: Keychain, replaceUnreadable = false): Promise<StoredCredential> {
  const value = await keychain.read();
  if (value === undefined) return {};
  const credential = parsedObject(value);
  if (credential) return credential;
  if (replaceUnreadable) return {};
  throw new UnreadableCredentialError();
}

function hasSession({ clientInformation, tokens }: StoredCredential): boolean {
  return Boolean(clientInformation && tokens);
}

function parsedObject(value: string): StoredCredential | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Security: JSON.parse's message quotes the item near the bad character, which can be part of a token.
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as StoredCredential) : undefined;
}

function issuedTokens(provider: KeychainOAuthProvider): StoredOAuthTokens {
  const tokens = provider.tokens();
  if (!tokens) throw new Error('sign-in finished without tokens');
  return tokens;
}

/** A refresh, which never opens the browser, has no `state`. */
type ProviderOptions = Omit<SignInOptions, 'signInTimeoutMs'> & { redirectUrl: string; state?: string };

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

  // The client leaves an empty state out of the authorization URL.
  state(): string {
    return this.options.state ?? '';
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

// The bridge accepts any port for 127.0.0.1. A return without this sign-in's state (any page can send the browser
// here) is turned away and neither ends nor fails the wait.
async function startLoopback(timeoutMs: number, state: string): Promise<Loopback> {
  let resolve: (callback: Callback) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const callback = new Promise<Callback>((onCallback, onError) => {
    resolve = onCallback;
    reject = onError;
  });
  callback.catch(() => {});
  const timer = setTimeout(() => reject(new Error(`the browser sign-in timed out after ${timeoutMs / 1_000} s`)), timeoutMs);
  // code-guard: ignore (the RFC 8252 loopback redirect handler, kept whole as proved on a real sign-in)
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(FOREIGN_CALLBACK_STATUS, { 'content-type': 'text/plain', connection: 'close' }).end('This is not the sign-in in progress.');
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
