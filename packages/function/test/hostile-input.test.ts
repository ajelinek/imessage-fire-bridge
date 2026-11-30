// F002 TSM006: a published identity (CIMD) the bridge must not trust is refused before the consent page,
// and no client record is stored, end to end through the Hosting emulator. The private and link-local
// hosts are refused before any connection (unit-tested in cimd-fetch.test.ts, with the fetch timeout);
// the other rows are served by the Hosting emulator from hosting/emulator-test/ (firebase.json redirects
// redirected-client.json). Prod also publishes those files but refuses them: they are http.
// Self-registrations are capped while unused: the cap test owns that state, so it first deletes every
// pending registration other tests left, and finally deletes the ones it made, so no other test hits the cap.
// Input the bridge cannot even parse (a client id that is not a URL, Basic credentials that are not valid
// %-encoding) gets an OAuth invalid_client error, never a server error.
import { expect, onTestFinished, test } from 'vitest';
import { PENDING_REGISTRATION_CAP } from '../src/oauth/clients.js';
import {
  authorizeWith,
  callTool,
  clientRecord,
  clientRecords,
  connectAsOwner,
  deletePendingRegistrations,
  EMULATOR_OWNER_UID,
  exchangeCode,
  exchangeCodeWithBasicAuth,
  ownerIdToken,
  PUBLIC_BASE_URL,
  registerClient,
  requestRegistration,
  startAuthorization,
  type Tokens,
} from './support.js';

const HOSTILE_IDENTITIES = [
  { problem: 'has a host that is a private network address', clientId: 'https://10.0.0.1/identity.json' },
  { problem: 'has a host that is a link-local address', clientId: 'https://169.254.169.254/identity.json' },
  { problem: "redirects to another address on the emulator's Hosting", clientId: emulatorFixture('redirected-client.json') },
  { problem: 'serves an identity document larger than the bridge accepts', clientId: emulatorFixture('oversized-client.json') },
  { problem: 'serves an identity document that declares a different client identity', clientId: emulatorFixture('mismatched-client.json') },
];

test.each(HOSTILE_IDENTITIES)('a published identity that $problem is refused before consent and no registration is created @TS009 @errorPath', async ({ clientId }) => {
  // Given the owner's account exists and is enabled, and the client's published identity URL is hostile.
  await ownerIdToken();

  // When the client starts sign-in using that published identity URL as its client identity.
  const { page, html, pending } = await startAuthorization(clientId);

  // Then the client is told its client identity is invalid.
  expect(page.status).toBe(400);
  expect(JSON.parse(html)).toMatchObject({ error: 'invalid_client' });

  // And the owner is never shown a consent page for the client.
  expect(page.headers.get('content-type')).not.toContain('text/html');
  expect(pending).toBe('');

  // And no registration is stored for the client.
  expect(await clientRecord(clientId)).toBeUndefined();
});

test('self-registrations beyond the cap are refused and existing registrations are untouched @TS010 @errorPath', async () => {
  // Given the owner's account exists and is enabled.
  const idToken = await ownerIdToken();

  // And clients have already registered themselves up to the bridge's self-registration cap.
  await deletePendingRegistrations();
  onTestFinished(deletePendingRegistrations);
  const preCapClientId = await registerClient('before the cap');
  await registerMore(PENDING_REGISTRATION_CAP - 1);
  const before = await clientRecords();

  // When another client tries to register itself.
  const refused = await requestRegistration('over the cap');

  // Then the client is told registration is refused.
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ error: 'invalid_client_metadata', error_description: 'registration limit reached; try again later' });

  // And no registration is stored for that client, and every registration stored before is unchanged.
  const after = await clientRecords();
  expect(after.map(({ name }) => name)).toEqual(before.map(({ name }) => name));
  expect(after).toEqual(before);

  // And a client that registered before the cap was reached can still connect and call whoami as the owner.
  const exchange = await exchangeCode(preCapClientId, await authorizeWith(preCapClientId, idToken));
  expect(exchange.status).toBe(200);
  const tokens = (await exchange.json()) as Tokens;
  expect(await callTool(tokens.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: preCapClientId });
});

type Answer = { response: Response; body: string };

// Each row's request, and the OAuth error the bridge answers it with instead of a server error.
const MALFORMED_INPUTS = [
  {
    input: 'a published-identity client id that is not a valid URL',
    action: 'starts sign-in',
    send: sendUnparsableClientId,
    status: 400,
    error: 'invalid_client',
  },
  {
    input: 'client credentials that cannot be decoded',
    action: 'exchanges a sign-in code for tokens',
    send: sendUndecodableCredentials,
    status: 401,
    error: 'invalid_client',
  },
];

test.each(MALFORMED_INPUTS)('a client sending $input when it $action gets a clean OAuth error and the bridge keeps serving @TS011 @edgePath', async ({ send, status, error }) => {
  // Given the owner's account exists and is enabled.
  await ownerIdToken();

  // When a client sends the malformed input.
  const { response, body } = await send();

  // Then the client is told what is wrong with its request, as an OAuth error, not that the bridge failed.
  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(JSON.parse(body)).toMatchObject({ error });

  // And a well-formed client can then connect and call whoami as the owner.
  const { clientId, tokens } = await connectAsOwner();
  expect(await callTool(tokens.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
});

/** Starts sign-in with an https client id whose host cannot be parsed. */
async function sendUnparsableClientId(): Promise<Answer> {
  const { page, html } = await startAuthorization('https://not a valid host/identity.json');
  return { response: page, body: html };
}

/** Exchanges a real sign-in code with client_secret_basic credentials whose client id is not valid %-encoding. */
async function sendUndecodableCredentials(): Promise<Answer> {
  const clientId = await registerClient('undecodable credentials');
  const approval = await authorizeWith(clientId, await ownerIdToken());
  const response = await exchangeCodeWithBasicAuth(Buffer.from('%E0%A4%A:secret').toString('base64'), approval);
  return { response, body: await response.text() };
}

/** Registers this many more clients, one at a time. */
async function registerMore(count: number): Promise<void> {
  for (let index = 1; index <= count; index++) await registerClient(`up to the cap ${index}`);
}

function emulatorFixture(name: string): string {
  return new URL(`/emulator-test/${name}`, PUBLIC_BASE_URL).href;
}
