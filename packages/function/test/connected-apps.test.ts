// The Mac app's connected-apps procedures (apps.list, apps.revoke), end to end through the Hosting emulator.
// TS017: a token works only where it belongs: the app's base-URL token is refused at the MCP endpoint, and a connector's
// MCP-address token at apps.revoke, while each still works at its own address. TS018: a revoke of a bad or unknown id is
// refused and changes nothing. Any client but the Mac app is FORBIDDEN, and the REST routes these replaced are gone.
// TS007: registrations waiting for a sign-in and apps unused past the refresh-token lifetime are left out of the list.
import { TRPCError } from '@trpc/server';
import { expect, test } from 'vitest';
import { appRouter } from '../src/router.js';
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
  freshAccessToken,
  ISSUED_OR_RUN,
  listedAppIds,
  listedApps,
  MCP_URL,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  registerClient,
  requestTrpc,
  restoreEmulatorOwner,
  revokeListedApp,
  timestamp,
  writeClientRecord,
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
type BadId = { problem: string; answer: string; id: (claudeCodeId: string) => string; status: number; code: string };

const DAY_MS = 24 * 60 * 60 * 1_000;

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
    attempt: 'a revoke of Claude Code (apps.revoke)',
    use: async ({ claudeCode }) => requestTrpc(await freshAccessToken(claudeCode), 'apps.revoke', { id: clientRecordId(claudeCode.clientId) }),
    refusal: expectNotSignedIn,
    // Nothing is revoked: Claude Code's record is not stamped revoked, and its token version is unchanged.
    nothingHappened: (_reply, { before, after }) => {
      expect(after).not.toHaveProperty('revokedAt');
      expect(after?.['tokenVersion']).toEqual(before?.['tokenVersion']);
    },
  },
];

const BAD_IDS: BadId[] = [
  {
    problem: 'an id that is not 64 lowercase hex characters',
    answer: 'a bad request',
    // Claude Code's own id in upper case: hex, 64 characters, but not the lowercase form the bridge names records by.
    id: (claudeCodeId) => claudeCodeId.toUpperCase(),
    status: 400,
    code: 'BAD_REQUEST',
  },
  {
    problem: 'a well-formed id that no registration has',
    answer: 'not found',
    id: () => clientRecordId('https://never-registered.example/client'),
    status: 404,
    code: 'NOT_FOUND',
  },
];

// Given the bridge is running on the emulator suite behind its public address, and the owner's account exists and is enabled.
// And Claude Code is connected and holds an access token issued for the bridge's MCP address.
// And the app holds an access token the bridge issued to it for the bridge's public address (it is the Mac app).
async function connectCallers(): Promise<Callers> {
  await restoreEmulatorOwner();
  const idToken = await ownerIdToken();
  return { claudeCode: await connectWith(idToken, MCP_URL, 'Claude Code'), app: await connectWith(idToken, PUBLIC_BASE_URL) };
}

async function expectEachTokenStillWorks({ claudeCode, app }: Callers): Promise<void> {
  // And Claude Code's next tool call with its own access token confirms the caller is the owner.
  expect(await callTool(await freshAccessToken(claudeCode), 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCode.clientId });
  // And the app's own access token gets the connected-apps list, naming Claude Code.
  expect(await listedAppIds(app)).toContain(clientRecordId(claudeCode.clientId));
}

test('the Mac app lists the connected apps with itself marked, and a revoke answers whether it revoked itself @happyPath', async () => {
  // Given Claude Code is connected and the app is the Mac app.
  const { claudeCode, app } = await connectCallers();
  const [claudeCodeId, appId] = [clientRecordId(claudeCode.clientId), clientRecordId(app.clientId)];

  // When the app lists the connected apps, then each carries only its id, name, times and whether it is the caller.
  const listed = await listedApps(app);
  expect(listed.find(({ id }) => id === claudeCodeId)).toEqual({ id: claudeCodeId, name: 'Claude Code', lastUsedAt: expect.any(Number), connectedAt: expect.any(Number), isThisCaller: false });
  expect(listed.find(({ id }) => id === appId)).toMatchObject({ isThisCaller: true });

  // When the app revokes Claude Code, then the answer names it and says it is not the caller, and the list drops it.
  expect(await revokeListedApp(app, claudeCodeId)).toEqual({ revoked: claudeCodeId, isThisCaller: false });
  expect(await listedAppIds(app)).not.toContain(claudeCodeId);
});

test.each(MISPLACED_TOKENS)(
  '$token used for $attempt is told to sign in, and each token still works where it belongs @TS017 @errorPath',
  async ({ use, refusal, nothingHappened }) => {
    const callers = await connectCallers();
    const { claudeCode } = callers;
    const before = await clientRecord(claudeCode.clientId);

    // When the token is used where it does not belong.
    const response = await use(callers);

    // Then the caller is refused as not signed in, and nothing happened.
    refusal(response.clone());
    nothingHappened((await response.json()) as Reply, { before, after: await clientRecord(claudeCode.clientId) });

    await expectEachTokenStillWorks(callers);
  },
);

test.each(BAD_IDS)('a revoke of $problem gets $answer and changes nothing @TS018 @errorPath', async ({ id, status, code }) => {
  const callers = await connectCallers();
  // A fresh token first, as a refresh records the app's last use; the call itself must write nothing.
  const appToken = await freshAccessToken(callers.app);
  const before = await clientRecords();

  // When the app's access token is used to revoke that id.
  const response = await requestTrpc(appToken, 'apps.revoke', { id: id(clientRecordId(callers.claudeCode.clientId)) });

  // Then the answer is the refusal, revoking nothing, and every record, its fields and update time, is as it was.
  expect(response.status).toBe(status);
  const reply = (await response.json()) as { error?: { data?: { code?: string } } };
  expect(reply).not.toHaveProperty('result');
  expect(reply.error?.data?.code).toBe(code);
  expect(await clientRecords()).toEqual(before);

  await expectEachTokenStillWorks(callers);
});

test('any client but the Mac app is FORBIDDEN from listing or revoking connected apps, and nothing is revoked @errorPath', async () => {
  // Given Claude Code is connected, and an agent calls the procedures in-process as the MCP tools would.
  const { claudeCode } = await connectCallers();
  const before = await clientRecord(claudeCode.clientId);
  const agent = appRouter.createCaller({ uid: EMULATOR_OWNER_UID, clientId: claudeCode.clientId, macApp: false });
  const forbidden = (error: unknown) => error instanceof TRPCError && error.code === 'FORBIDDEN';

  // When it lists the connected apps or revokes Claude Code, then each is FORBIDDEN, and Claude Code's record is unchanged.
  await expect(agent.apps.list()).rejects.toSatisfy(forbidden);
  await expect(agent.apps.revoke({ id: clientRecordId(claudeCode.clientId) })).rejects.toSatisfy(forbidden);
  expect(await clientRecord(claudeCode.clientId)).toEqual(before);
});

test('the connected-apps REST routes are gone: the Mac app token gets the catch-all not found @errorPath', async () => {
  const { app, claudeCode } = await connectCallers();
  const authorization = `Bearer ${await freshAccessToken(app)}`;

  const list = await fetch(new URL('/connected-apps', PUBLIC_BASE_URL), { headers: { authorization } });
  const revoke = await fetch(new URL('/connected-apps/revoke', PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ id: clientRecordId(claudeCode.clientId) }),
  });

  expect([list.status, revoke.status]).toEqual([404, 404]);
  expect(await clientRecord(claudeCode.clientId)).not.toHaveProperty('revokedAt');
});

test('registrations waiting for a sign-in and apps unused past the refresh-token lifetime are left out until used again @TS007 @edgePath', async () => {
  // Given the app is the Mac app, "Old Tool" was last used 31 days ago (its refresh token is fresh), and "Half Tool"
  // registered but never finished its sign-in.
  await restoreEmulatorOwner();
  const idToken = await ownerIdToken();
  const app = await connectWith(idToken, PUBLIC_BASE_URL);
  const oldTool = await connectWith(idToken, MCP_URL, 'Old Tool');
  const now = Date.now();
  await writeClientRecord(oldTool.clientId, { lastSeenAt: timestamp(now - 60 * DAY_MS), lastUsedAt: timestamp(now - 31 * DAY_MS) });
  const halfToolId = clientRecordId(await registerClient('Half Tool'));
  const oldToolId = clientRecordId(oldTool.clientId);

  // When the app lists the connected apps, then neither is listed.
  const listed = await listedAppIds(app);
  expect(listed).toContain(clientRecordId(app.clientId));
  expect(listed).not.toContain(oldToolId);
  expect(listed).not.toContain(halfToolId);

  // When Old Tool refreshes its sign-in, then it is listed again, and Half Tool still is not.
  await freshAccessToken(oldTool);
  const relisted = await listedAppIds(app);
  expect(relisted).toContain(oldToolId);
  expect(relisted).not.toContain(halfToolId);
});
