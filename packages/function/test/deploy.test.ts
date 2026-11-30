// F002 TSM004: the emulator suite runs the same generated functions source the one-command deploy
// publishes (firebase.json), the deploy declares the expiry, cleanup, sign-up and artifact policies that
// keep cost bounded, and a sign-in on the emulator leaves only records those expiry policies cover.
// F003 TSM005: the same configuration serves the Mac app's /firebase-token and its outbox read, and the deploy
// grants the runtime service account the Token Creator role it signs those sign-ins with.
// The deploy itself, real TTL deletion, the real Auth setting and the real grant are manual prod checks (spike/SETUP.md).
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { doc, getDoc } from 'firebase/firestore';
import { assert, expect, test } from 'vitest';
import { DEPLOY_POLICIES } from '../scripts/deploy-policies.mjs';
import { authConfigRequest, deployCommands } from '../scripts/deploy.mjs';
import { DEPLOY_DIR, REPO_ROOT } from '../scripts/package.mjs';
import { PROJECT_ID } from '../src/web-config.js';
import {
  authorizeWith,
  clientRecord,
  codeMarker,
  EMULATOR_OWNER_UID,
  exchangeCode,
  exchangeForTokens,
  jwtPayload,
  ownerIdToken,
  PUBLIC_BASE_URL,
  registerClient,
  requestFirebaseToken,
  signInWithFirebaseToken,
  timestampMillis,
  writeFirestoreDocument,
} from './support.js';

const REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000;
// Covers the round trip between the test's clock reads and the function's write.
const CLOCK_TOLERANCE_MS = 60_000;
// The marker outlives its code by this much (src/oauth.ts), so a replay is still caught until the code expires.
const MARKER_GRACE_MS = 60_000;
// Any project number: the plan only names the runtime service account it derives from it.
const PROJECT_NUMBER = '123456789012';

type FirebaseConfig = {
  functions: { source: string }[];
  hosting: { rewrites: { source: string; function: { functionId: string } }[] };
};

test(
  'the emulator suite runs the bridge from the same configuration the one-command deploy publishes, and sign-in leaves only expiring records @TS006 @happyPath',
  async () => {
    // Given the shared workspace is built; when the emulator suite is started from the deploy configuration.
    expectEmulatorsRunDeployConfiguration();
    const commands = deployCommands(PROJECT_ID, PROJECT_NUMBER);

    // Then the deploy configuration applies an expiry policy to single-use sign-in code markers.
    // And applies a cleanup policy to unused self-registrations.
    expect(DEPLOY_POLICIES.ttl).toEqual([
      { collectionGroup: 'oauthCodes', field: 'expireAt' },
      { collectionGroup: 'oauthClients', field: 'expireAt' },
    ]);
    for (const { collectionGroup, field } of DEPLOY_POLICIES.ttl) {
      expect(commands).toContainEqual(expect.arrayContaining(['gcloud', 'ttls', 'update', field, `--collection-group=${collectionGroup}`, '--enable-ttl']));
    }
    expect(commands).toContainEqual(expect.arrayContaining(['firebase', 'functions:artifacts:setpolicy', '--days', '1', '--force']));

    // And leaves account sign-up disabled (the Auth emulator has no such setting; prod is checked by hand).
    const signUp = authConfigRequest(PROJECT_ID);
    expect(signUp.url.searchParams.get('updateMask')).toBe('client.permissions.disabledUserSignup');
    expect(signUp.body).toEqual({ client: { permissions: { disabledUserSignup: true } } });

    // When a client registers itself.
    const registeredAt = Date.now();
    const clientId = await registerClient('expiring registration');

    // Then its registration is set to expire if it is never used.
    const registrationExpiry = timestampMillis(await clientRecord(clientId), 'expireAt');
    expect(registrationExpiry).toBeGreaterThanOrEqual(registeredAt + REGISTRATION_TTL_MS - CLOCK_TOLERANCE_MS);
    expect(registrationExpiry).toBeLessThanOrEqual(Date.now() + REGISTRATION_TTL_MS + CLOCK_TOLERANCE_MS);

    // When the owner signs in and the client exchanges its sign-in code.
    const approval = await authorizeWith(clientId, await ownerIdToken());
    expect((await exchangeCode(clientId, approval)).status).toBe(200);

    // Then the used code is kept with an expiry time that the deploy's expiry policy covers.
    const markerPolicy = DEPLOY_POLICIES.ttl.find(({ collectionGroup }) => collectionGroup === 'oauthCodes');
    assert(markerPolicy, 'the deploy config has an oauthCodes TTL policy');
    const markerExpiry = timestampMillis(await codeMarker(approval.code), markerPolicy.field);
    expect(markerExpiry).toBeGreaterThan(Date.now());
    expect(markerExpiry).toBeLessThanOrEqual(Number(jwtPayload(approval.code)['exp']) * 1000 + MARKER_GRACE_MS);

    // And the client's registration is no longer set to expire as unused.
    const usedClient = await clientRecord(clientId);
    expect(usedClient).toBeDefined();
    expect(usedClient).not.toHaveProperty('expireAt');
  },
);

test(
  "the deploy configuration serves the Mac app's link, and the deploy grants the Token Creator role it needs @TS010 @happyPath",
  async () => {
    // Given the shared workspace is built, and the owner's account exists and is enabled.
    const idToken = await ownerIdToken();
    // And the owner holds an access token the bridge issued for its base URL, as the Mac app asks.
    const clientId = await registerClient('mac app link');
    const { access_token: accessToken } = await exchangeForTokens(clientId, await authorizeWith(clientId, idToken, PUBLIC_BASE_URL));
    const openRequestId = randomUUID();
    await writeFirestoreDocument(`outbox/${openRequestId}`, { status: { stringValue: 'queued' } });

    // When the emulator suite is started from the deploy configuration.
    expectEmulatorsRunDeployConfiguration();

    // Then the public address trades the access token, at the matching API version, for an owner sign-in.
    const response = await requestFirebaseToken(accessToken);
    expect(response.status).toBe(200);
    const { customToken } = (await response.json()) as { customToken: string };
    const session = await signInWithFirebaseToken(customToken);
    try {
      expect(session.user.uid).toBe(EMULATOR_OWNER_UID);
      expect((await session.user.getIdTokenResult()).claims['owner']).toBe(true);

      // And the security rules let that owner-claim session read open send requests in the outbox.
      const openRequest = await getDoc(doc(session.db, 'outbox', openRequestId));
      expect(openRequest.data()).toEqual({ status: 'queued' });
    } finally {
      await session.close();
    }

    // When the deploy command plan is inspected.
    const commands = deployCommands(PROJECT_ID, PROJECT_NUMBER);

    // Then it grants the function's runtime service account (2nd gen runs as the default compute account) the
    // Token Creator role on itself, once, alongside the F002 publish and policy steps.
    const runtimeAccount = `${PROJECT_NUMBER}-compute@developer.gserviceaccount.com`;
    const grants = commands.filter((command) => command.includes('add-iam-policy-binding'));
    expect(grants).toEqual([
      [
        ...['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding', runtimeAccount],
        ...[`--member=serviceAccount:${runtimeAccount}`, '--role=roles/iam.serviceAccountTokenCreator', `--project=${PROJECT_ID}`],
      ],
    ]);
    expect(commands).toContainEqual(expect.arrayContaining(['gcloud', 'firestore', 'ttls', 'update', '--enable-ttl']));
    expect(commands).toContainEqual(expect.arrayContaining(['firebase', 'functions:artifacts:setpolicy']));

    // And the grant is an add-binding (no set-policy, no condition), so a second run plans and leaves the same binding.
    expect(commands.flat()).not.toContain('set-iam-policy');
    expect(deployCommands(PROJECT_ID, PROJECT_NUMBER)).toEqual(commands);
  },
);

// The emulator suite runs the bridge from the deploy configuration: one firebase.json, whose functions source
// is the generated (built) directory and whose Hosting sends the domain root to the api function.
function expectEmulatorsRunDeployConfiguration(): void {
  expect(existsSync(join(DEPLOY_DIR, 'lib', 'index.js'))).toBe(true);
  expect(existsSync(join(DEPLOY_DIR, 'pnpm-lock.yaml'))).toBe(true);
  const firebase = JSON.parse(readFileSync(join(REPO_ROOT, 'firebase.json'), 'utf8')) as FirebaseConfig;
  expect(firebase.functions.map(({ source }) => source)).toEqual([relative(REPO_ROOT, DEPLOY_DIR)]);
  expect(firebase.hosting.rewrites.map((rewrite) => [rewrite.source, rewrite.function.functionId])).toEqual([
    ['/.well-known/**', 'api'],
    ['**', 'api'],
  ]);
  expect(deployCommands(PROJECT_ID, PROJECT_NUMBER)).toContainEqual(['firebase', 'deploy', '--only', 'functions,firestore:rules,hosting', '--project', PROJECT_ID]);
}
