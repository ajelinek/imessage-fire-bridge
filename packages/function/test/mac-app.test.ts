// F009 TS007 (closes D04 advisory A4): only the owner's Mac app holds base-URL access. A sign-in for the bridge's public
// address makes that app the Mac app, and signs any other Mac app out of base-URL access (latest sign-in wins); a
// base-URL token of an app that is not the Mac app, or from before F009, is refused at every base-URL call. A connector's
// /mcp sign-in neither makes nor unmakes the Mac app, and keeps working. The Mac app's own Firebase session (a custom
// token) never approves a sign-in: the consent page takes only the owner's Google sign-in.
import { expect, test } from 'vitest';
import {
  callTool,
  clientRecord,
  clientRecordId,
  completeAuthorization,
  type Connection,
  connectWith,
  deleteMacAppPointer,
  EMULATOR_OWNER_UID,
  freshAccessToken,
  longLivedCopy,
  macAppPointer,
  MCP_URL,
  ownerClaimSession,
  ownerIdToken,
  PUBLIC_BASE_URL,
  refresh,
  registerClient,
  requestConnectedApps,
  requestFirebaseToken,
  requestTrpc,
  restoreEmulatorOwner,
  startAuthorization,
  writeClientRecord,
} from './support.js';

const NOT_MAC_APP = 'This app is not your Mac app. Sign in again from the Mac app.';
// What the consent page for a base-URL sign-in carries, and a connector's does not.
const MAC_APP_WARNING = 'id="mac-app"';
// How long a test's copy of an app's access token lives: past the emulator's 5-second tokens, for the steps after it.
const HELD_TOKEN_LIFETIME_S = 120;

type BaseUrlCall = { call: string; send: (accessToken: string) => Promise<Response> };

const BASE_URL_CALLS: BaseUrlCall[] = [
  { call: 'a tRPC read (/trpc)', send: trpcListChats },
  { call: 'the Firebase sign-in exchange (/firebase-token)', send: requestFirebaseToken },
  { call: 'the connected-apps list (/connected-apps)', send: (accessToken) => requestConnectedApps(accessToken) },
];

test("the consent page for a base-URL sign-in warns that the app will act as the owner's Mac app; a connector's does not @TS007 @happyPath", async () => {
  // Given a self-registered client.
  const clientId = await registerClient('Mac app?');

  // When it asks to sign in for the bridge's public address, and for its MCP address.
  const macApp = await startAuthorization(clientId, PUBLIC_BASE_URL);
  const connector = await startAuthorization(clientId, MCP_URL);

  // Then only the base-URL page warns that the app becomes the Mac app and signs any other Mac app out.
  expect(macApp.page.status).toBe(200);
  expect(macApp.html).toContain(MAC_APP_WARNING);
  expect(macApp.html).toMatch(/signed out/);
  expect(connector.page.status).toBe(200);
  expect(connector.html).not.toContain(MAC_APP_WARNING);
});

test('a newer Mac-app sign-in signs the previous Mac app out of base-URL access, and a connector keeps working @TS007 @errorPath', async () => {
  // Given the owner's account exists, and app A signed in for the bridge's public address: it is the Mac app.
  await restoreEmulatorOwner();
  const idToken = await ownerIdToken();
  const appA = await connectWith(idToken, PUBLIC_BASE_URL, 'Mac app A');
  const heldByA = await longLivedCopy(appA.tokens.access_token, HELD_TOKEN_LIFETIME_S);
  expect((await trpcListChats(heldByA)).status).toBe(200);

  // When app B signs in for the bridge's public address, and then a connector signs in for the MCP address.
  const appB = await connectWith(idToken, PUBLIC_BASE_URL, 'Mac app B');
  const connector = await connectWith(idToken, MCP_URL, 'Claude Code');

  // Then B is the Mac app, and A no longer is.
  expect(await clientRecord(appB.clientId)).toMatchObject({ macApp: { booleanValue: true } });
  expect(await clientRecord(appA.clientId)).not.toHaveProperty('macApp');
  // And A's base-URL access token is refused as not the Mac app at every base-URL call, and its refresh is refused.
  for (const { send } of BASE_URL_CALLS) await expectNotMacApp(await send(heldByA));
  await expectRefreshRefused(appA);
  // And B's works at every base-URL call, and the connector's MCP token still calls tools as the owner.
  for (const { send } of BASE_URL_CALLS) expect((await send(await freshAccessToken(appB))).status).toBe(200);
  expect(await callTool(await freshAccessToken(connector), 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: connector.clientId });
});

test('with no Mac app yet, a Mac-app sign-in is designated through the pointer, and the next one clears it through the pointer @TS007 @happyPath', async () => {
  // Given the owner's account exists, and no app has been designated the Mac app yet (no pointer, as before F009).
  await restoreEmulatorOwner();
  const idToken = await ownerIdToken();
  await deleteMacAppPointer();

  // When app A signs in for the bridge's public address.
  const appA = await connectWith(idToken, PUBLIC_BASE_URL, 'First Mac app');

  // Then the pointer names A's record, A is the Mac app, and its base-URL token works.
  expect(await macAppPointer()).toMatchObject({ recordId: { stringValue: clientRecordId(appA.clientId) } });
  expect(await clientRecord(appA.clientId)).toMatchObject({ macApp: { booleanValue: true } });
  expect((await trpcListChats(await freshAccessToken(appA))).status).toBe(200);

  // When app B signs in for the bridge's public address.
  const appB = await connectWith(idToken, PUBLIC_BASE_URL, 'Second Mac app');

  // Then the pointer names B's record, and the record it named before (A's) is no longer the Mac app.
  expect(await macAppPointer()).toMatchObject({ recordId: { stringValue: clientRecordId(appB.clientId) } });
  expect(await clientRecord(appB.clientId)).toMatchObject({ macApp: { booleanValue: true } });
  expect(await clientRecord(appA.clientId)).not.toHaveProperty('macApp');
});

test.each(BASE_URL_CALLS)('a base-URL token from before F009 (its record names no Mac app) is refused at $call @TS007 @errorPath', async ({ send }) => {
  // Given the owner's account exists, and an app signed in for the bridge's public address before Mac apps were
  // designated: its record has no macApp.
  await restoreEmulatorOwner();
  const app = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL, 'Mac app before F009');
  const held = await longLivedCopy(app.tokens.access_token, HELD_TOKEN_LIFETIME_S);
  await writeClientRecord(app.clientId, {}, ['macApp']);

  // When it makes the call with its access token, then it is refused as not the Mac app, and so is its refresh.
  await expectNotMacApp(await send(held));
  await expectRefreshRefused(app);
});

test("the Mac app's Firebase session cannot approve a sign-in on the consent page: only the owner's Google sign-in can @errorPath", async () => {
  // Given the owner's account exists, and the Mac app signed in and holds its owner-claim Firebase session.
  await restoreEmulatorOwner();
  const macApp = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL, 'Mac app');
  const session = await ownerClaimSession(macApp.tokens.access_token);
  try {
    // When that session's ID token is posted to approve another client's sign-in.
    const consent = await startAuthorization(await registerClient('Some connector'));
    const response = await completeAuthorization(consent.pending, await session.user.getIdToken());

    // Then it is refused as not the owner, and the reply carries no sign-in code or redirect.
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'not_owner' });
  } finally {
    await session.close();
  }
});

/** GET /trpc/read.listChats as the Mac app would: this bearer token, at the app's API version. */
function trpcListChats(accessToken: string): Promise<Response> {
  return requestTrpc(accessToken, 'read.listChats', {}, { query: true });
}

/** Expects the bearer refusal for a base-URL token of an app that is not the Mac app: 401, invalid_token, saying so. */
async function expectNotMacApp(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  expect(await response.json()).toMatchObject({ error: 'invalid_token', error_description: NOT_MAC_APP });
}

/** Expects the app's refresh to be refused as not the Mac app: invalid_grant, saying so. */
async function expectRefreshRefused({ clientId, tokens }: Connection): Promise<void> {
  const response = await refresh(clientId, tokens.refresh_token);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_grant', error_description: NOT_MAC_APP });
}
