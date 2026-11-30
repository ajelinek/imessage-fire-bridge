// F001 daemon stand-in: the D02 native-app OAuth flow against the function, then the outbox listener.
// First run: discovery, DCR (or CIMD with --cimd), PKCE, browser sign-in, loopback redirect. Tokens and
// the client registration go to the macOS Keychain. Later runs start from the Keychain without a browser.
// Usage: tsx src/scripts/oauth-daemon.ts [--env emulator|prod] [--cimd] [--reset] [--once]
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { UnauthorizedError, type OAuthClientProvider, type OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { signInWithCustomToken } from 'firebase/auth';
import { collection, onSnapshot, type Timestamp } from 'firebase/firestore';
import { initClient, publicBaseUrl, toEnv } from './lib.js';

const KEYCHAIN_SERVICE = 'imessage-fire-bridge-spike';

const { values } = parseArgs({
  options: {
    env: { type: 'string' },
    cimd: { type: 'boolean', default: false },
    reset: { type: 'boolean', default: false },
    once: { type: 'boolean', default: false },
  },
});
const env = toEnv(values.env);
const baseUrl = publicBaseUrl(env);
const mcpUrl = new URL('/mcp', baseUrl);
const account = `${env}-${values.cimd ? 'cimd' : 'dcr'}`;

async function main(): Promise<void> {
  if (values.reset) {
    keychainDelete(account);
    console.log(`${stamp()} cleared Keychain item ${KEYCHAIN_SERVICE}/${account}`);
  }

  const loopback = await startLoopback();
  const provider = new KeychainOAuthProvider(account, loopback.redirectUrl, values.cimd ? new URL('/spike-client.json', baseUrl).href : undefined);

  const startedAt = Date.now();
  const mcp = await connectMcp(provider, loopback.code);
  console.log(`${stamp()} MCP connected in ${Date.now() - startedAt}ms, browser opened: ${provider.browserOpened}`);
  const whoami = await mcp.callTool({ name: 'whoami', arguments: {} });
  console.log(`${stamp()} whoami: ${JSON.stringify(whoami.structuredContent)}`);
  await mcp.close();
  loopback.close();

  const accessToken = (await provider.tokens())?.access_token;
  const response = await fetch(new URL('/firebase-token', baseUrl), { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw new Error(`/firebase-token failed: HTTP ${response.status} ${await response.text()}`);
  const { customToken } = (await response.json()) as { customToken: string };
  const firebase = initClient(env, 'oauth-daemon');
  const { user } = await signInWithCustomToken(firebase.auth, customToken);
  const claims = (await user.getIdTokenResult()).claims;
  console.log(`${stamp()} Firebase signed in as ${user.uid}, owner claim: ${claims['owner'] === true}`);

  onSnapshot(
    collection(firebase.db, 'outbox'),
    (snapshot) => {
      for (const change of snapshot.docChanges()) {
        const data = change.doc.data();
        const changedAt = (data['updatedAt'] ?? data['createdAt']) as Timestamp | undefined;
        const latency = changedAt ? `${Date.now() - changedAt.toMillis()}ms` : 'n/a';
        console.log(`${stamp()} ${change.type} ${change.doc.id} status=${data['status']} to=${data['to']} latency=${latency}`);
      }
      if (values.once) process.exit(0);
    },
    (error) => console.error(`${stamp()} listener error: ${error.code} ${error.message}`),
  );
}

async function connectMcp(provider: OAuthClientProvider, loopbackCode: Promise<string>): Promise<Client> {
  const client = new Client({ name: 'fire-bridge-spike-daemon', version: '0.1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
    return client;
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  // The SDK redirected to the browser. Finish with the code from the loopback redirect, then reconnect.
  const code = await loopbackCode;
  const transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
  await transport.finishAuth(code);
  const authed = new Client({ name: 'fire-bridge-spike-daemon', version: '0.1.0' });
  await authed.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
  return authed;
}

type Stored = { clientInformation?: OAuthClientInformationMixed; tokens?: OAuthTokens; discoveryState?: OAuthDiscoveryState };

class KeychainOAuthProvider implements OAuthClientProvider {
  browserOpened = false;
  private stored: Stored;
  private verifier = '';

  constructor(
    private readonly account: string,
    readonly redirectUrl: string,
    readonly clientMetadataUrl: string | undefined,
  ) {
    this.stored = keychainRead(account) ?? {};
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Fire Bridge spike daemon (DCR)',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  clientInformation() {
    return this.stored.clientInformation;
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed) {
    console.log(`${stamp()} client registered: ${clientInformation.client_id}`);
    this.save({ clientInformation });
  }

  tokens() {
    return this.stored.tokens;
  }

  saveTokens(tokens: OAuthTokens) {
    console.log(`${stamp()} tokens saved (expires_in=${tokens.expires_in}s, refresh token: ${tokens.refresh_token ? 'yes' : 'no'})`);
    this.save({ tokens });
  }

  redirectToAuthorization(authorizationUrl: URL) {
    this.browserOpened = true;
    console.log(`${stamp()} opening browser for sign-in: ${authorizationUrl.origin}${authorizationUrl.pathname}`);
    execFile('open', [authorizationUrl.href]);
  }

  saveCodeVerifier(codeVerifier: string) {
    this.verifier = codeVerifier;
  }

  codeVerifier() {
    return this.verifier;
  }

  saveDiscoveryState(discoveryState: OAuthDiscoveryState) {
    this.save({ discoveryState });
  }

  discoveryState() {
    return this.stored.discoveryState;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    console.log(`${stamp()} invalidating stored ${scope}`);
    if (scope === 'all') this.stored = {};
    if (scope === 'client') delete this.stored.clientInformation;
    if (scope === 'tokens') delete this.stored.tokens;
    if (scope === 'discovery') delete this.stored.discoveryState;
    keychainWrite(this.account, this.stored);
  }

  private save(patch: Stored) {
    this.stored = { ...this.stored, ...patch };
    keychainWrite(this.account, this.stored);
  }
}

// RFC 8252 loopback redirect on an OS-assigned port. The function accepts any port for 127.0.0.1.
async function startLoopback(): Promise<{ redirectUrl: string; code: Promise<string>; close: () => void }> {
  let resolveCode: (code: string) => void = () => {};
  let rejectCode: (error: Error) => void = () => {};
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  code.catch(() => {});
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const received = url.searchParams.get('code');
    res.writeHead(200, { 'content-type': 'text/plain' }).end(error ? `Sign-in failed: ${error}` : 'Signed in. You can close this tab.');
    if (error) rejectCode(new Error(`authorization failed: ${error} ${url.searchParams.get('error_description') ?? ''}`));
    else if (received) resolveCode(received);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { redirectUrl: `http://127.0.0.1:${port}/callback`, code, close: () => server.close() };
}

// The spike passes the item on the command line, which is briefly visible in the process list. The
// menu-bar app uses Electron safeStorage or keytar instead (D02).
function keychainRead(account: string): Stored | undefined {
  try {
    return JSON.parse(execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as Stored;
  } catch {
    return undefined;
  }
}

function keychainWrite(account: string, value: Stored): void {
  execFileSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w', JSON.stringify(value)], { stdio: 'ignore' });
}

function keychainDelete(account: string): void {
  try {
    execFileSync('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], { stdio: 'ignore' });
  } catch {
    // Nothing stored.
  }
}

function stamp(): string {
  return new Date().toISOString();
}

await main();
