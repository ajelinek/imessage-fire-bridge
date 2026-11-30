// F002 TSM004: the emulator suite runs the same generated functions source the one-command deploy
// publishes (firebase.json), the deploy declares the expiry, cleanup, sign-up and artifact policies that
// keep cost bounded, and a sign-in on the emulator leaves only records those expiry policies cover.
// The deploy itself, real TTL deletion and the real Auth setting are manual prod checks (spike/SETUP.md).
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assert, expect, test } from 'vitest';
import { DEPLOY_POLICIES } from '../scripts/deploy-policies.mjs';
import { authConfigRequest, deployCommands } from '../scripts/deploy.mjs';
import { DEPLOY_DIR, REPO_ROOT } from '../scripts/package.mjs';
import { PROJECT_ID } from '../src/web-config.js';
import { authorizeWith, clientRecord, codeMarker, exchangeCode, jwtPayload, ownerIdToken, registerClient, timestampMillis } from './support.js';

const REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000;
// Covers the round trip between the test's clock reads and the function's write.
const CLOCK_TOLERANCE_MS = 60_000;
// The marker outlives its code by this much (src/oauth.ts), so a replay is still caught until the code expires.
const MARKER_GRACE_MS = 60_000;

type FirebaseConfig = {
  functions: { source: string }[];
  hosting: { rewrites: { source: string; function: { functionId: string } }[] };
};

test(
  'the emulator suite runs the bridge from the same configuration the one-command deploy publishes, and sign-in leaves only expiring records @TS006 @happyPath',
  async () => {
    // Given the shared workspace is built into the generated functions source.
    expect(existsSync(join(DEPLOY_DIR, 'lib', 'index.js'))).toBe(true);
    expect(existsSync(join(DEPLOY_DIR, 'pnpm-lock.yaml'))).toBe(true);

    // When the emulator suite is started from the deploy configuration: one firebase.json, whose functions
    // source is that generated directory and whose Hosting sends the domain root to the api function.
    const firebase = JSON.parse(readFileSync(join(REPO_ROOT, 'firebase.json'), 'utf8')) as FirebaseConfig;
    expect(firebase.functions.map(({ source }) => source)).toEqual([relative(REPO_ROOT, DEPLOY_DIR)]);
    expect(firebase.hosting.rewrites.map((rewrite) => [rewrite.source, rewrite.function.functionId])).toEqual([
      ['/.well-known/**', 'api'],
      ['**', 'api'],
    ]);
    const commands = deployCommands(PROJECT_ID);
    expect(commands).toContainEqual(['firebase', 'deploy', '--only', 'functions,firestore:rules,hosting', '--project', PROJECT_ID]);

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
