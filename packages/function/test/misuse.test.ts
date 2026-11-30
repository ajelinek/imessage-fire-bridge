// F002 TSM005: a connected client that misuses a sign-in code or a token is refused, is issued nothing and
// runs no tool, while its genuine access token keeps working, end to end through the Hosting emulator.
// Intended: the genuine token survives a code replay, as stateless tokens cannot be revoked.
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { SignJWT } from 'jose';
import {
  authorizeWith,
  callTool,
  type Connection,
  connectWith,
  EMULATOR_OWNER_UID,
  exchangeCode,
  expectInvalidGrant,
  expectInvalidToken,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  randomVerifier,
} from './support.js';

type ConnectedClient = Connection & { idToken: string };
type Misuse = {
  misuse: string;
  attempt: (client: ConnectedClient) => Promise<Response>;
  refusal: (response: Response) => void | Promise<void>;
};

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

/** The owner approves the client again, and the client exchanges that new code with a verifier it never sent. */
async function exchangeWithWrongVerifier({ clientId, idToken }: ConnectedClient): Promise<Response> {
  const { code } = await authorizeWith(clientId, idToken);
  return exchangeCode(clientId, { code, codeVerifier: randomVerifier() });
}

/** An access token with the client's genuine claims, signed by a key the bridge does not hold. */
function forgedAccessToken(clientId: string): Promise<string> {
  return new SignJWT({ typ: 'at', cid: clientId, sub: EMULATOR_OWNER_UID, aud: MCP_URL.href })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(PUBLIC_BASE_URL.href)
    .setExpirationTime('5m')
    .sign(randomBytes(32));
}
