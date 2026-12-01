// F004 TSM005: the Mac app's connected-apps list and revoke calls, end to end through the Hosting emulator.
// TS017: a token works only where it belongs. The app's base-URL token is refused at the MCP endpoint, and a
// connector's MCP-address token is refused at the list and revoke calls, while each still works at its own address.
// TS018: a list or revoke call with a bad API version or id is refused as documented and changes nothing.
import { expect, test } from 'vitest';
import { API_VERSION } from '../src/api-contract.js';
import {
  callTool,
  clientRecord,
  clientRecordId,
  clientRecords,
  type Connection,
  connectWith,
  EMULATOR_OWNER_UID,
  expectInvalidToken,
  expectNotSignedIn,
  ISSUED_OR_RUN,
  freshAccessToken,
  listedAppIds,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  requestConnectedApps,
  requestRevoke,
  restoreEmulatorOwner,
} from './support.js';

type Callers = { claudeCode: Connection; app: Connection };
type Reply = Record<string, unknown>;
/** Claude Code's `oauthClients` record (Firestore REST field values) before and after the misuse. */
type Records = { before: Reply | undefined; after: Reply | undefined };
type MisplacedToken = {
  token: string;
  attempt: string;
  use: (callers: Callers) => Promise<Response>;
  refusal: (response: Response) => void;
  nothingHappened: (reply: Reply, records: Records) => void;
};

const MISPLACED_TOKENS: MisplacedToken[] = [
  {
    // F004 decision Q6: the MCP endpoint takes only tokens issued for its own address, never the Mac app's audience.
    token: "the app's access token for the bridge's public address",
    attempt: 'a tool call',
    use: async ({ app }) => postMcp(`Bearer ${await freshAccessToken(app)}`),
    // The caller is pointed to the bridge's resource metadata.
    refusal: expectInvalidToken,
    // And no tool runs.
    nothingHappened: (reply) => {
      for (const key of ISSUED_OR_RUN) expect(reply).not.toHaveProperty(key);
    },
  },
  {
    token: "Claude Code's access token for the bridge's MCP address",
    attempt: 'the connected-apps list at the matching API version',
    use: async ({ claudeCode }) => requestConnectedApps(await freshAccessToken(claudeCode)),
    refusal: expectNotSignedIn,
    // The answer lists no apps.
    nothingHappened: (reply) => expect(reply).not.toHaveProperty('apps'),
  },
  {
    token: "Claude Code's access token for the bridge's MCP address",
    attempt: 'a revoke of Claude Code at the matching API version',
    use: async ({ claudeCode }) => requestRevoke(await freshAccessToken(claudeCode), clientRecordId(claudeCode.clientId)),
    refusal: expectNotSignedIn,
    // Nothing is revoked: Claude Code's record is not stamped revoked, and its token version is unchanged.
    nothingHappened: (_reply, { before, after }) => {
      expect(after).not.toHaveProperty('revokedAt');
      expect(after?.['tokenVersion']).toEqual(before?.['tokenVersion']);
    },
  },
];

type BadCall = {
  call: string;
  problem: string;
  answer: string;
  send: (appToken: string, claudeCodeId: string) => Promise<Response>;
  status: number;
  refusal: Reply;
};

// 1.5 is a number but not a whole one: the list sends it as the query text "1.5", the revoke as the JSON number.
const NOT_A_WHOLE_NUMBER = API_VERSION + 0.5;
const BAD_REQUEST = { status: 400, refusal: { error: 'invalid_request' } };
// The 409 names the bridge's own API version, so the app can say which side to update.
const API_MISMATCH = { status: 409, refusal: { error: 'incompatible_api_version', apiVersion: API_VERSION } };
// Well formed (a client id's SHA-256, as every record id is), but no app ever registered this client id.
const UNREGISTERED_ID = clientRecordId('https://never-registered.example/client');

const BAD_CALLS: BadCall[] = [
  {
    call: 'connected-apps list',
    problem: 'an API version that is not a whole number',
    answer: 'a bad request (400 invalid_request)',
    send: (token) => requestConnectedApps(token, NOT_A_WHOLE_NUMBER),
    ...BAD_REQUEST,
  },
  {
    call: 'revoke of Claude Code',
    problem: 'an API version that is not a whole number',
    answer: 'a bad request (400 invalid_request)',
    send: (token, claudeCodeId) => requestRevoke(token, claudeCodeId, NOT_A_WHOLE_NUMBER),
    ...BAD_REQUEST,
  },
  {
    call: 'connected-apps list',
    problem: "an API version one above the bridge's",
    answer: "an API mismatch (409 incompatible_api_version) naming the bridge's version",
    send: (token) => requestConnectedApps(token, API_VERSION + 1),
    ...API_MISMATCH,
  },
  {
    call: 'revoke of Claude Code',
    problem: "an API version one below the bridge's",
    answer: "an API mismatch (409 incompatible_api_version) naming the bridge's version",
    send: (token, claudeCodeId) => requestRevoke(token, claudeCodeId, API_VERSION - 1),
    ...API_MISMATCH,
  },
  {
    call: 'revoke',
    problem: 'an id that is not 64 lowercase hex characters',
    answer: 'a bad request (400 invalid_request)',
    // Claude Code's own id in upper case: hex, 64 characters, but not the lowercase form the bridge names records by.
    send: (token, claudeCodeId) => requestRevoke(token, claudeCodeId.toUpperCase()),
    ...BAD_REQUEST,
  },
  {
    call: 'revoke',
    problem: 'a well-formed id that no registration has',
    answer: 'not found (404 not_found)',
    send: (token) => requestRevoke(token, UNREGISTERED_ID),
    status: 404,
    refusal: { error: 'not_found' },
  },
];

// Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
// And Claude Code is connected and holds an access token issued for the bridge's MCP address.
// And the app holds an access token the bridge issued to it for the bridge's public address.
async function connectCallers(): Promise<Callers> {
  await restoreEmulatorOwner();
  const idToken = await ownerIdToken();
  return { claudeCode: await connectWith(idToken, MCP_URL, 'Claude Code'), app: await connectWith(idToken, PUBLIC_BASE_URL) };
}

async function expectEachTokenStillWorks({ claudeCode, app }: Callers): Promise<void> {
  // And Claude Code's next tool call with its own access token confirms the caller is the owner.
  expect(await callTool(await freshAccessToken(claudeCode), 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCode.clientId });
  // And the app's own access token gets the connected-apps list at the matching API version, naming Claude Code.
  expect(await listedAppIds(app)).toContain(clientRecordId(claudeCode.clientId));
}

test.each(MISPLACED_TOKENS)(
  '$token used for $attempt is told to sign in, and each token still works where it belongs @TS017 @errorPath',
  async ({ use, refusal, nothingHappened }) => {
    // Given the owner's account is enabled, Claude Code is connected, and the app holds a base-URL token.
    const callers = await connectCallers();
    const { claudeCode, app } = callers;
    const before = await clientRecord(claudeCode.clientId);

    // When the token is used where it does not belong.
    const response = await use({ claudeCode, app });

    // Then the caller is refused as not signed in.
    refusal(response.clone());
    // And nothing happened.
    nothingHappened((await response.json()) as Reply, { before, after: await clientRecord(claudeCode.clientId) });

    await expectEachTokenStillWorks(callers);
  },
);

test.each(BAD_CALLS)('a $call sent with $problem gets $answer and changes nothing @TS018 @errorPath', async ({ send, status, refusal }) => {
  // Given the owner's account is enabled, Claude Code is connected, and the app holds a base-URL token.
  const callers = await connectCallers();
  const { claudeCode, app } = callers;
  // A fresh token first, as a refresh records the app's last use; the call itself must write nothing.
  const appToken = await freshAccessToken(app);
  const before = await clientRecords();

  // When the app's access token is used for the call.
  const response = await send(appToken, clientRecordId(claudeCode.clientId));

  // Then the answer is the documented refusal.
  expect(response.status).toBe(status);
  const reply = (await response.json()) as Reply;
  expect(reply).toMatchObject(refusal);
  // And the answer lists no apps and revokes nothing.
  expect(reply).not.toHaveProperty('apps');
  expect(reply).not.toHaveProperty('revoked');
  // And no registration has been created or changed: every record, its fields and update time, is as it was.
  expect(await clientRecords()).toEqual(before);

  await expectEachTokenStillWorks(callers);
});
