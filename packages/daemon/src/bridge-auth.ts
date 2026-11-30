// Signing the app in to the bridge (D05 native-app OAuth), adapted from the spike's oauth-daemon onto the v2
// OAuth client: discovery, DCR as a public client, PKCE, the browser sign-in and an RFC 8252 loopback
// redirect on an OS-assigned port. No MCP connection: the app asks for the bridge's base-URL audience, the
// one /firebase-token accepts. The registration and tokens live only in the Keychain; discovery state stays
// in memory (it is public metadata, and keeping it out leaves the item well inside security's line bound).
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

/** What the app keeps in its Keychain item. */
type StoredCredential = { clientInformation?: StoredOAuthClientInformation; tokens?: StoredOAuthTokens };
export type SignInOptions = { baseUrl: URL; keychain: Keychain; openBrowser: (url: URL) => void | Promise<void>; logger: Logger };
/** The authorization response the browser brought back: the code, and the issuer that sent it (RFC 9207). */
type Callback = { authorizationCode: string; iss: string | undefined };
type Loopback = { redirectUrl: string; callback: Promise<Callback>; close: () => Promise<void> };

/** Signs in through the browser (registering first when the Keychain holds no registration); returns the tokens. */
export async function signIn(options: SignInOptions): Promise<StoredOAuthTokens> {
  const { baseUrl } = options;
  const loopback = await startLoopback();
  try {
    const provider = await KeychainOAuthProvider.load({ ...options, redirectUrl: loopback.redirectUrl });
    if ((await auth(provider, { serverUrl: baseUrl })) === 'REDIRECT') {
      const callback = await loopback.callback;
      await loopback.close();
      await auth(provider, { serverUrl: baseUrl, ...callback });
    }
    const tokens = provider.tokens();
    if (!tokens) throw new Error('sign-in finished without tokens');
    return tokens;
  } finally {
    await loopback.close();
  }
}

type ProviderOptions = SignInOptions & { redirectUrl: string };

class KeychainOAuthProvider implements OAuthClientProvider {
  private verifier = '';
  private discovery: OAuthDiscoveryState | undefined;

  private constructor(
    private readonly options: ProviderOptions,
    private stored: StoredCredential,
  ) {}

  static async load(options: ProviderOptions): Promise<KeychainOAuthProvider> {
    const value = await options.keychain.read();
    // The item holds only what save() below wrote.
    return new KeychainOAuthProvider(options, value === undefined ? {} : (JSON.parse(value) as StoredCredential));
  }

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

// RFC 8252 loopback redirect on an OS-assigned port; the bridge accepts any port for 127.0.0.1.
async function startLoopback(): Promise<Loopback> {
  let resolve: (callback: Callback) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const callback = new Promise<Callback>((onCallback, onError) => {
    resolve = onCallback;
    reject = onError;
  });
  callback.catch(() => {});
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
  return { redirectUrl: `http://127.0.0.1:${port}/callback`, callback, close: () => closeServer(server) };
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (!server.listening) return Promise.resolve();
  const closed = new Promise<void>((done) => server.close(() => done()));
  server.closeAllConnections();
  return closed;
}
