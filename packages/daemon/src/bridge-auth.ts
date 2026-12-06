// Signing the app in to the bridge (D05 native-app OAuth) with the v2 OAuth client: discovery, DCR as a public client,
// PKCE, the browser sign-in and an RFC 8252 loopback redirect on an OS-assigned port; a restart refreshes the stored
// tokens instead, with no browser. No MCP connection: the app asks for the bridge's base-URL audience, the one
// /firebase-token accepts. The registration and tokens live only in the Keychain; discovery state stays in memory (it
// is public metadata, and keeping it out leaves the item well inside security's line bound).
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
// How the loopback answers a return that does not carry back its sign-in's state.
const FOREIGN_CALLBACK_STATUS = 400;

/** What the app keeps in its Keychain item. */
type StoredCredential = { clientInformation?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens };
export type SignInOptions = {
  baseUrl: URL;
  keychain: Keychain;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** How long a browser sign-in waits for the owner to finish before it fails and closes its return address. */
  signInTimeoutMs: number;
  /** The fetch for every call to the bridge (discovery, registration, tokens); the global fetch when omitted. */
  fetch?: FetchLike;
  /** Called when the start is a restart (the Keychain holds a bridge session to refresh), before any bridge call. */
  onRestart?: () => void;
  /**
   * The owner chose "Sign In…": the start signs in through the browser over whatever stored credential it cannot use.
   * A Keychain item that is not a readable bridge credential counts as none, and a bridge session the item still holds
   * is not refreshed: Signed out leaves one only when the bridge ended its sign-in and the Keychain failed to delete it.
   * Either way the browser sign-in registers anew and replaces the item. Without it, an unreadable item fails the start
   * (UnreadableCredentialError). A locked keychain fails the start either way.
   */
  replaceStored?: boolean;
  /**
   * The owner chose "Unlock Keychain…": the start is a restart or nothing, so a Keychain that holds no bridge session
   * fails it (NoStoredSessionError) without the browser or a new registration.
   */
  restartOnly?: boolean;
};
/** A refresh never opens the browser. */
export type RefreshOptions = Omit<SignInOptions, 'openBrowser' | 'signInTimeoutMs' | 'onRestart' | 'replaceStored' | 'restartOnly'>;

/** The Keychain item holds a value that is not a readable bridge credential; its message quotes none of it. */
export class UnreadableCredentialError extends Error {
  constructor() {
    super('the Keychain item is not a readable bridge credential');
    this.name = 'UnreadableCredentialError';
  }
}
/** The Keychain holds no bridge session (no item, or one without both a registration and tokens) to refresh. */
export class NoStoredSessionError extends Error {
  constructor() {
    super('the Keychain holds no bridge session to refresh');
    this.name = 'NoStoredSessionError';
  }
}
/** The authorization response the browser brought back: the code, and the issuer that sent it (RFC 9207). */
type Callback = { authorizationCode: string; iss: string | undefined };
type Loopback = { redirectUrl: string; callback: Promise<Callback>; close: () => Promise<void> };

/**
 * Starts the app's bridge session and returns its tokens. With a registration and tokens in the Keychain (a
 * restart) it refreshes them without the browser; otherwise it signs in through the browser, registering first
 * when the Keychain holds no registration (unless `restartOnly`, when it rejects with NoStoredSessionError instead).
 * With `replaceStored`, a bridge session in the Keychain is signed in over through the browser, registering anew.
 */
export async function startSession(options: SignInOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain, options.replaceStored);
  // Not a restart: the item is read first, so a locked keychain still fails the start, but the session is the one a
  // sign-in the bridge ended left behind. The new registration's save overwrites it before the sign-in page opens.
  if (options.replaceStored && hasSession(stored)) return signIn(options, {});
  if (!hasSession(stored)) {
    if (options.restartOnly) throw new NoStoredSessionError();
    return signIn(options, stored);
  }
  options.onRestart?.();
  return refreshSession(options, stored);
}

/** While linked: refreshes the bridge session the Keychain holds, without the browser, and returns the rotated tokens (already saved). */
export async function refreshStoredSession(options: RefreshOptions): Promise<StoredOAuthTokens> {
  const stored = await loadCredential(options.keychain);
  if (!hasSession(stored)) throw new NoStoredSessionError();
  return refreshSession(options, stored);
}

// The refreshed tokens are saved to the Keychain by the client (saveTokens). When the bridge refuses the refresh
// with an OAuth error such as invalid_grant, the client retries once with the same tokens (the provider has no
// invalidateCredentials) and then rejects with that refusal. A server_error, or any non-OAuth failure such as a
// token request that gets no answer at all, instead falls back to a new sign-in, whose browser step fails rather
// than opens unasked, naming the status the bridge answered the token request with. So that this fallback does
// not hide a missing answer, a failed refresh rejects with the first bridge call's own no-answer error,
// unchanged, whichever call got none: the caller can then tell an unreachable bridge from a refusal.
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

/**
 * The item's credential; it holds only what KeychainOAuthProvider.save wrote. An item that is not a JSON object is
 * unreadable, and is none when `replaceUnreadable`.
 */
async function loadCredential(keychain: Keychain, replaceUnreadable = false): Promise<StoredCredential> {
  const value = await keychain.read();
  if (value === undefined) return {};
  const credential = parsedObject(value);
  if (credential) return credential;
  if (replaceUnreadable) return {};
  throw new UnreadableCredentialError();
}

/** Whether the credential holds a bridge session to refresh: both a registration and tokens. */
function hasSession({ clientInformation, tokens }: StoredCredential): boolean {
  return Boolean(clientInformation && tokens);
}

/** The item's value parsed, when it is a JSON object (not null, not an array); undefined for anything else. */
function parsedObject(value: string): StoredCredential | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // JSON.parse's message quotes the item around the bad character, which can be part of a token: it is dropped.
    return undefined;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as StoredCredential) : undefined;
}

function issuedTokens(provider: KeychainOAuthProvider): StoredOAuthTokens {
  const tokens = provider.tokens();
  if (!tokens) throw new Error('sign-in finished without tokens');
  return tokens;
}

/** `state`: the browser sign-in's OAuth state; a refresh, which never opens the browser, has none. */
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

// RFC 8252 loopback redirect on an OS-assigned port; the bridge accepts any port for 127.0.0.1. The callback
// fails once the timeout passes without one (the owner never finished in the browser); close ends the wait. A return
// without this sign-in's state (any page can send the browser here) is turned away and neither ends nor fails it.
async function startLoopback(timeoutMs: number, state: string): Promise<Loopback> {
  let resolve: (callback: Callback) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const callback = new Promise<Callback>((onCallback, onError) => {
    resolve = onCallback;
    reject = onError;
  });
  callback.catch(() => {});
  const timer = setTimeout(() => reject(new Error(`the browser sign-in timed out after ${timeoutMs / 1_000} s`)), timeoutMs);
  // code-guard: ignore (the RFC 8252 loopback redirect handler, kept whole as F001 proved it)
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
