// F002 TSM001: an MCP client connects from the bridge URL alone, either registering itself (DCR) or by its
// published identity URL (CIMD), with PKCE, end to end through the Hosting emulator so discovery is
// served at the public root. A self-registered client may also be confidential (client_secret_basic or
// client_secret_post); the bridge keeps only a hash of its secret.
import { expect, test } from 'vitest';
import { consentPage } from '../src/oauth/consent-page.js';
import {
  approveAuthorization,
  authorizeWith,
  basicCredentials,
  callTool,
  clientRecord,
  type ConfidentialAuthMethod,
  EMULATOR_OWNER_UID,
  emulatorFixture,
  exchangeCode,
  exchangeCodeWithBasicAuth,
  exchangeForTokens,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  registerClient,
  registerConfidentialClient,
  RESOURCE_METADATA_URL,
  STATE,
  startAuthorization,
  type Tokens,
} from './support.js';

const CLIENT_NAME = 'Claude <Desktop> & "Co"';
const ESCAPED_CLIENT_NAME = 'Claude &lt;Desktop&gt; &amp; &quot;Co&quot;';
// The consent page shows the full origin the approval returns to, scheme included.
const RETURN_ORIGIN = 'http://127.0.0.1:7777';
// Only a client with a published identity has a 'Published by' row.
const PUBLISHER_ROW = 'id="publisher"';
// Served by the Hosting emulator from hosting/emulator-test/client.json, which a deploy never publishes (firebase.json's
// hosting.ignore); prod would refuse it anyway: it is http, and the http allowance exists only under the Functions emulator.
const IDENTITY_URL = emulatorFixture('client.json');
const IDENTITY_NAME = 'Fire Bridge emulator test client';

type CodeGrant = Parameters<typeof exchangeCode>[1];
/** How a confidential client presents its secret when it exchanges its sign-in code. */
const CONFIDENTIAL_EXCHANGES: { authMethod: ConfidentialAuthMethod; exchange: (clientId: string, clientSecret: string, grant: CodeGrant) => Promise<Response> }[] = [
  {
    authMethod: 'client_secret_basic',
    exchange: (clientId, clientSecret, grant) => exchangeCodeWithBasicAuth(basicCredentials(clientId, clientSecret), grant),
  },
  { authMethod: 'client_secret_post', exchange: (clientId, clientSecret, grant) => exchangeCode(clientId, grant, clientSecret) },
];

test('a self-registering client connects from the bridge URL alone and calls whoami as the owner @TS001 @happyPath', async () => {
  // Given: only the bridge URL; the owner's account exists.
  const idToken = await ownerIdToken();

  // When the client calls without signing in, it is pointed at the resource metadata.
  const unauthenticated = await postMcp();
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.headers.get('www-authenticate')).toContain(`resource_metadata="${RESOURCE_METADATA_URL}"`);

  // Both metadata documents are at the root of the public address.
  const resource = (await (await fetch(RESOURCE_METADATA_URL)).json()) as Record<string, unknown>;
  expect(resource).toMatchObject({ resource: MCP_URL.href, authorization_servers: [PUBLIC_BASE_URL.href] });
  const server = (await (await fetch(new URL('/.well-known/oauth-authorization-server', PUBLIC_BASE_URL))).json()) as Record<string, unknown>;
  expect(server).toMatchObject({
    issuer: PUBLIC_BASE_URL.href,
    registration_endpoint: new URL('/register', PUBLIC_BASE_URL).href,
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
  });

  // The client registers itself and sends the owner to the consent page.
  const clientId = await registerClient(CLIENT_NAME);
  const consent = await startAuthorization(clientId);
  expect(consent.page.status).toBe(200);
  expect(consent.page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(consent.html).toContain(`<code id="host">${RETURN_ORIGIN}</code>`);
  expect(consent.html).toContain(ESCAPED_CLIENT_NAME);
  expect(consent.html).not.toContain(CLIENT_NAME);
  expect(consent.html).not.toContain(PUBLISHER_ROW);

  // The owner signs in with Google and approves the request that page showed: back to the client
  // with a code and its state.
  const { code, redirect } = await approveAuthorization(consent, idToken);
  expect(`${redirect.origin}${redirect.pathname}`).toBe(`${RETURN_ORIGIN}/callback`);
  expect(redirect.searchParams.get('state')).toBe(STATE);
  // The redirect names the issuer the metadata publishes (RFC 9207).
  expect(redirect.searchParams.get('iss')).toBe(PUBLIC_BASE_URL.href);

  // The client exchanges the code with its PKCE verifier for both tokens.
  const tokens = await exchangeForTokens(clientId, { code, codeVerifier: consent.codeVerifier });
  expect(tokens).toMatchObject({ token_type: 'Bearer', access_token: expect.any(String), refresh_token: expect.any(String) });

  // whoami (protocol 2026-07-28) confirms the caller is the owner.
  expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});

test('a client with a published identity connects without registering itself @TS002 @happyPath', async () => {
  // Given: the owner's account exists and the client's identity document is published at its own URL.
  const idToken = await ownerIdToken();

  // When the client starts sign-in with its identity URL as its client id (no /register call).
  const consent = await startAuthorization(IDENTITY_URL);

  // Then the consent page shows the name and return origin from the published identity, and the host that publishes it.
  expect(consent.page.status).toBe(200);
  expect(consent.html).toContain(IDENTITY_NAME);
  expect(consent.html).toContain(`<code id="host">${RETURN_ORIGIN}</code>`);
  expect(consent.html).toContain(`<code ${PUBLISHER_ROW}>${new URL(IDENTITY_URL).host}</code>`);

  // And nothing is stored for the client before the owner approves it.
  expect(await clientRecord(IDENTITY_URL)).toBeUndefined();

  // When the owner signs in and approves, and the client exchanges the code with its PKCE verifier.
  const { code } = await approveAuthorization(consent, idToken);
  const tokens = await exchangeForTokens(IDENTITY_URL, { code, codeVerifier: consent.codeVerifier });

  // Then whoami confirms the caller is the owner, connected as that identity.
  expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: IDENTITY_URL });

  // And the approved client is recorded by its published identity, with no self-registration.
  const record = await clientRecord(IDENTITY_URL);
  expect(record).toMatchObject({ via: { stringValue: 'cimd' }, clientName: { stringValue: IDENTITY_NAME }, lastSeenAt: { timestampValue: expect.any(String) } });
  expect(record).not.toHaveProperty('client');
});

test.each(CONFIDENTIAL_EXCHANGES)(
  'a self-registered $authMethod client exchanges its code only with its own secret, which the bridge does not store @TS001 @happyPath',
  async ({ authMethod, exchange }) => {
    // Given the owner's account exists, and a client registered itself as confidential.
    const idToken = await ownerIdToken();
    const { clientId, clientSecret, registration } = await registerConfidentialClient(authMethod);

    // Then the registration reply hands the client its secret, which does not expire.
    expect(registration).toMatchObject({ token_endpoint_auth_method: authMethod, client_secret: expect.any(String), client_secret_expires_at: 0 });

    // When the owner approves, and the client exchanges the code with a wrong secret, it is refused.
    const approval = await authorizeWith(clientId, idToken);
    const refused = await exchange(clientId, `${clientSecret}-wrong`, approval);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe('invalid_client');

    // When it exchanges the same code with its own secret, it gets tokens and whoami confirms the owner.
    const response = await exchange(clientId, clientSecret, approval);
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as Tokens;
    expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });

    // And the client's stored registration holds no copy of its secret.
    const record = await clientRecord(clientId);
    expect(record).toMatchObject({ via: { stringValue: 'dcr' } });
    expect(JSON.stringify(record)).not.toContain(clientSecret);
  },
);

test("the consent page shows a custom-scheme return address with its scheme, and a published identity's host @TS002 @edgePath", () => {
  // Given a published identity at https://claude.ai that returns to the claudeai:// scheme (URL.origin is 'null' there).
  const html = consentPage({
    pending: 'pending',
    clientName: 'Claude',
    redirectUri: 'claudeai://claude.ai/api/mcp/auth_callback',
    macApp: false,
    identityUrl: 'https://claude.ai/oauth/mcp-client-metadata',
  });

  // Then the page shows the scheme and host it returns to, and the host that publishes the identity.
  expect(html).toContain('<code id="host">claudeai://claude.ai</code>');
  expect(html).toContain(`<code ${PUBLISHER_ROW}>claude.ai</code>`);

  // When the return address is a private-use scheme with no host.
  const hostless = consentPage({ pending: 'pending', clientName: 'App', redirectUri: 'com.example.app:/oauth/callback', macApp: false });

  // Then the page shows the scheme and path it returns to.
  expect(hostless).toContain('<code id="host">com.example.app:/oauth/callback</code>');
});
