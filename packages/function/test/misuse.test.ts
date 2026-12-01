// F002 TSM005: a connected client that misuses a sign-in code or a token is refused, is issued nothing and
// runs no tool, while its genuine access token keeps working, end to end through the Hosting emulator.
// Intended: the genuine token survives a code replay, as stateless tokens cannot be revoked.
// F003 TSM007: a caller that misuses the bridge's Firebase sign-in exchange (/firebase-token) gets no sign-in token and
// creates no account, while the Mac app's own access token still gets the owner's sign-in.
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { SignJWT } from 'jose';
import {
  authorizeWith,
  callTool,
  type Connection,
  connectWith,
  EMULATOR_OWNER_UID,
  emulatorAccountUids,
  exchangeCode,
  expectInvalidGrant,
  expectInvalidToken,
  expectNotSignedIn,
  expiredAccessToken,
  MCP_URL,
  ownerClaimSession,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  randomVerifier,
  requestFirebaseToken,
  restoreEmulatorOwner,
} from './support.js';

type ConnectedClient = Connection & { idToken: string };
type Misuse = {
  misuse: string;
  attempt: (client: ConnectedClient) => Promise<Response>;
  refusal: (response: Response) => void | Promise<void>;
};
/** A misuse at /firebase-token: the access token the caller sends (none when undefined), given the app's own connection. */
type LinkMisuse = { misuse: string; accessToken: (app: ConnectedClient) => Promise<string | undefined> };

// What a refused reply must not carry: a token issued by /token or a tool result run by /mcp.
const ISSUED_OR_RUN = ['access_token', 'refresh_token', 'result'];

const MISUSES: Misuse[] = [
  {
    misuse: 'exchanges a sign-in code it has already exchanged',
    attempt: ({ clientId, approval }) => exchangeCode(clientId, approval),
    refusal: expectInvalidGrant,
  },
  {
    misuse: 'exchanges a new sign-in code with the wrong PKCE verifier',
    attempt: exchangeWithWrongVerifier,
    refusal: expectInvalidGrant,
  },
  {
    misuse: 'calls a tool using its refresh token as the access token',
    attempt: ({ tokens }) => postMcp(`Bearer ${tokens.refresh_token}`),
    refusal: expectInvalidToken,
  },
  {
    misuse: 'calls a tool with an access token signed by another key',
    attempt: async ({ clientId }) => postMcp(`Bearer ${await forgedAccessToken(clientId)}`),
    refusal: expectInvalidToken,
  },
  {
    // F004 decision Q6: the MCP endpoint takes only tokens issued for its own address, never the Mac app's audience.
    misuse: "calls a tool with an access token issued for the bridge's base address",
    attempt: async ({ idToken }) => postMcp(`Bearer ${(await connectWith(idToken, PUBLIC_BASE_URL)).tokens.access_token}`),
    refusal: expectInvalidToken,
  },
];

// The Mac app asks for the bridge's base-URL audience; a connector's tokens are for the /mcp address.
const LINK_MISUSES: LinkMisuse[] = [
  { misuse: 'sends no access token', accessToken: async () => undefined },
  { misuse: 'sends an access token signed by another key', accessToken: ({ clientId }) => forgedAccessToken(clientId, PUBLIC_BASE_URL) },
  { misuse: 'sends an access token that has expired', accessToken: ({ tokens }) => expiredAccessToken(tokens.access_token) },
  { misuse: "sends the app's refresh token as the access token", accessToken: async ({ tokens }) => tokens.refresh_token },
  {
    misuse: "sends an access token issued to a connector for the bridge's MCP address",
    accessToken: async ({ idToken }) => (await connectWith(idToken)).tokens.access_token,
  },
];

test.each(MISUSES)('a client that $misuse is refused and its genuine tokens keep working @TS008 @errorPath', async ({ attempt, refusal }) => {
  // Given a client has connected and the owner has signed in (per row: the emulator's access tokens are short-lived).
  const idToken = await ownerIdToken();
  const client = { ...(await connectWith(idToken)), idToken };

  // When the client misuses a code or token.
  const response = await attempt(client);

  // Then it is refused.
  await refusal(response.clone());

  // And no new tokens are issued and no tool runs.
  const reply = (await response.json()) as Record<string, unknown>;
  for (const key of ISSUED_OR_RUN) expect(reply).not.toHaveProperty(key);

  // And the client's genuine access token still calls whoami as the owner.
  expect(await callTool(client.tokens.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: client.clientId });
});

test.each(LINK_MISUSES)("a caller that $misuse at the bridge's Firebase sign-in exchange gets no sign-in token @TS018 @errorPath", async ({ accessToken }) => {
  // Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
  await restoreEmulatorOwner();
  // And the app holds an access token the bridge issued to it for the bridge's public address (per row: the emulator's
  // access tokens are short-lived).
  const idToken = await ownerIdToken();
  const app = { ...(await connectWith(idToken, PUBLIC_BASE_URL)), idToken };
  const accounts = await emulatorAccountUids();
  expect(accounts).toContain(EMULATOR_OWNER_UID);

  // When a caller asks the public address for a Firebase sign-in at the matching API version and misuses it.
  const response = await requestFirebaseToken(await accessToken(app));

  // Then the caller is refused as not signed in, and gets no sign-in token.
  expectNotSignedIn(response);
  expect(await response.json()).not.toHaveProperty('customToken');

  // And no Firebase account other than the owner's exists: the misuse created none. Other files' dedicated accounts
  // stand for the owner's on the shared emulator (stay-connected.test.ts), so the check is against the accounts before it.
  expect(await emulatorAccountUids()).toEqual(accounts);

  // And the app's own access token still gets a sign-in token for the owner's account carrying the owner claim.
  await (await ownerClaimSession(app.tokens.access_token)).close();
});

/** The owner approves the client again, and the client exchanges that new code with a verifier it never sent. */
async function exchangeWithWrongVerifier({ clientId, idToken }: ConnectedClient): Promise<Response> {
  const { code } = await authorizeWith(clientId, idToken);
  return exchangeCode(clientId, { code, codeVerifier: randomVerifier() });
}

/** An access token with the client's genuine claims for this audience (a connector's /mcp address unless given), signed by a key the bridge does not hold. */
function forgedAccessToken(clientId: string, audience = MCP_URL): Promise<string> {
  return new SignJWT({ typ: 'at', cid: clientId, sub: EMULATOR_OWNER_UID, aud: audience.href })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(PUBLIC_BASE_URL.href)
    .setExpirationTime('5m')
    .sign(randomBytes(32));
}
