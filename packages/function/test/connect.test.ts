// F002 TSM001: an MCP client connects from the bridge URL alone, either registering itself (DCR) or by its
// published identity URL (CIMD), with PKCE, end to end through the Hosting emulator so discovery is
// served at the public root.
import { expect, test } from 'vitest';
import {
  approveAuthorization,
  callTool,
  clientRecord,
  EMULATOR_OWNER_UID,
  exchangeCode,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  registerClient,
  STATE,
  startAuthorization,
  type Tokens,
} from './support.js';

const CLIENT_NAME = 'Claude <Desktop> & "Co"';
const ESCAPED_CLIENT_NAME = 'Claude &lt;Desktop&gt; &amp; &quot;Co&quot;';
const RETURN_HOST = '127.0.0.1:7777';
// Served by the Hosting emulator from hosting/emulator-test-client.json. Prod also publishes that file but
// refuses it: it is http, and the http allowance exists only under the Functions emulator.
const IDENTITY_URL = new URL('/emulator-test-client.json', PUBLIC_BASE_URL).href;
const IDENTITY_NAME = 'Fire Bridge emulator test client';

test('a self-registering client connects from the bridge URL alone and calls whoami as the owner @TS001 @happyPath', async () => {
  // Given: only the bridge URL; the owner's account exists.
  const idToken = await ownerIdToken();

  // When the client calls without signing in, it is pointed at the resource metadata.
  const unauthenticated = await postMcp();
  expect(unauthenticated.status).toBe(401);
  const resourceMetadataUrl = `${PUBLIC_BASE_URL.origin}/.well-known/oauth-protected-resource/mcp`;
  expect(unauthenticated.headers.get('www-authenticate')).toContain(`resource_metadata="${resourceMetadataUrl}"`);

  // Both metadata documents are at the root of the public address.
  const resource = (await (await fetch(resourceMetadataUrl)).json()) as Record<string, unknown>;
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
  expect(consent.html).toContain(`<code id="host">${RETURN_HOST}</code>`);
  expect(consent.html).toContain(ESCAPED_CLIENT_NAME);
  expect(consent.html).not.toContain(CLIENT_NAME);

  // The owner signs in with Google and approves the request that page showed: back to the client
  // with a code and its state.
  const { code, redirect } = await approveAuthorization(consent, idToken);
  expect(`${redirect.origin}${redirect.pathname}`).toBe(`http://${RETURN_HOST}/callback`);
  expect(redirect.searchParams.get('state')).toBe(STATE);

  // The client exchanges the code with its PKCE verifier for both tokens.
  const exchange = await exchangeCode(clientId, { code, codeVerifier: consent.codeVerifier });
  expect(exchange.status).toBe(200);
  const tokens = (await exchange.json()) as Tokens;
  expect(tokens).toMatchObject({ token_type: 'Bearer', access_token: expect.any(String), refresh_token: expect.any(String) });

  // whoami (protocol 2026-07-28) confirms the caller is the owner.
  expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});

test('a client with a published identity connects without registering itself @TS002 @happyPath', async () => {
  // Given: the owner's account exists and the client's identity document is published at its own URL.
  const idToken = await ownerIdToken();

  // When the client starts sign-in with its identity URL as its client id (no /register call).
  const consent = await startAuthorization(IDENTITY_URL);

  // Then the consent page shows the name and return host from the published identity.
  expect(consent.page.status).toBe(200);
  expect(consent.html).toContain(IDENTITY_NAME);
  expect(consent.html).toContain(`<code id="host">${RETURN_HOST}</code>`);

  // And no self-registration is created for the client.
  const record = await clientRecord(IDENTITY_URL);
  expect(record).toMatchObject({ via: { stringValue: 'cimd' } });
  expect(record).not.toHaveProperty('client');

  // When the owner signs in and approves, and the client exchanges the code with its PKCE verifier.
  const { code } = await approveAuthorization(consent, idToken);
  const exchange = await exchangeCode(IDENTITY_URL, { code, codeVerifier: consent.codeVerifier });
  expect(exchange.status).toBe(200);
  const tokens = (await exchange.json()) as Tokens;

  // Then whoami confirms the caller is the owner, connected as that identity.
  expect(await callTool(tokens.access_token, 'whoami', 'modern')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: IDENTITY_URL });
});
