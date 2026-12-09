// F002 TSM004: the emulator suite runs the same generated functions source the one-command deploy
// publishes (firebase.json), the deploy declares the expiry, cleanup, sign-up and artifact policies that
// keep cost bounded, and a sign-in on the emulator leaves only records those expiry policies cover.
// F003 TSM005: the same configuration serves the Mac app's /firebase-token and its outbox read, and the deploy
// runs the function as a dedicated service account with only the roles it needs (Token Creator signs those sign-ins).
// The deploy also turns sign-up off before publishing and pins the owner's UID it looks up.
// The deploy itself, real TTL deletion, the real Auth setting and the real grants are manual prod checks (docs/SETUP.md step 9).
// Hardening (D02 section 5): a deploy publishes none of the emulator suite's Hosting fixtures (firebase.json's
// hosting.ignore, which only the deploy applies), while the Hosting emulator still serves them.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob, relative } from 'node:path';
import { doc, getDoc } from 'firebase/firestore';
import { assert, expect, onTestFinished, test } from 'vitest';
import { DEPLOY_POLICIES } from '../scripts/deploy-policies.mjs';
import { authConfigRequest, deployCommands, deployParams, ownerLookupRequest, ownerUidOf, resolveProjectId } from '../scripts/deploy.mjs';
import { DEPLOY_DIR, REPO_ROOT } from '../scripts/package.mjs';
import { PROJECT_ID } from '../src/web-config.js';
import {
  authorizeWith,
  clientRecord,
  codeMarker,
  connectWith,
  deleteOutboxDocument,
  emulatorFixture,
  exchangeCode,
  jwtPayload,
  ownerClaimSession,
  ownerIdToken,
  PUBLIC_BASE_URL,
  registerClient,
  timestampMillis,
  writeFirestoreDocument,
} from './support.js';

const REGISTRATION_TTL_MS = 24 * 60 * 60 * 1000;
// Covers the round trip between the test's clock reads and the function's write.
const CLOCK_TOLERANCE_MS = 60_000;
// The marker outlives its code by this much (src/oauth.ts), so a replay is still caught until the code expires.
const MARKER_GRACE_MS = 60_000;

type FirebaseConfig = {
  functions: { source: string }[];
  hosting: { public: string; ignore: string[]; rewrites: { source: string; function: { functionId: string } }[] };
};
// Where the emulator suite's Hosting fixtures sit in the public directory.
const FIXTURE_DIR = 'emulator-test/';

test(
  'the emulator suite runs the bridge from the same configuration the one-command deploy publishes, and sign-in leaves only expiring records @TS006 @happyPath',
  async () => {
    // Given the shared workspace is built; when the emulator suite is started from the deploy configuration.
    expectEmulatorsRunDeployConfiguration();
    const commands = deployCommands(PROJECT_ID);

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

    // And pins the owner: it lists the project's Auth users (at most two) and takes the only one's UID.
    const lookup = ownerLookupRequest(PROJECT_ID);
    expect(lookup.method).toBe('GET');
    expect(lookup.url.href).toBe(`https://identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:batchGet?maxResults=2`);
    expect(ownerUidOf([{ localId: 'owner-uid' }])).toBe('owner-uid');
    // And stops when there is no user or more than one (the Identity Toolkit leaves `users` out when there are none).
    expect(() => ownerUidOf(undefined)).toThrow('no users');
    expect(() => ownerUidOf([{ localId: 'owner-uid' }, { localId: 'other-uid' }])).toThrow('more than one user');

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
  "the deploy configuration serves the Mac app's link, and the deploy runs it as a dedicated account with only the roles it needs @TS010 @happyPath",
  async () => {
    // Given the shared workspace is built, and the owner's account exists and is enabled.
    const idToken = await ownerIdToken();
    // And the owner holds an access token the bridge issued for its base URL, as the Mac app asks.
    const {
      tokens: { access_token: accessToken },
    } = await connectWith(idToken, PUBLIC_BASE_URL);
    const openRequestId = randomUUID();
    await writeFirestoreDocument(`outbox/${openRequestId}`, { status: { stringValue: 'queued' } });
    onTestFinished(() => deleteOutboxDocument(openRequestId));

    // When the emulator suite is started from the deploy configuration.
    expectEmulatorsRunDeployConfiguration();

    // Then the public address trades the access token, at the matching API version, for an owner sign-in.
    const session = await ownerClaimSession(accessToken);
    try {
      // And the security rules let that owner-claim session read open send requests in the outbox.
      const openRequest = await getDoc(doc(session.db, 'outbox', openRequestId));
      expect(openRequest.data()).toEqual({ status: 'queued' });
    } finally {
      await session.close();
    }

    // When the deploy command plan is inspected.
    const commands = deployCommands(PROJECT_ID);

    // Then it grants the service account the function runs as (src/index.ts) exactly four roles: Firestore, reading
    // users, the signing secret, and Token Creator on itself, each once, alongside the F002 publish and policy steps.
    // That account is the whole email the built function declares when the deploy reads it: firebase-tools grants
    // the signing secret to the declared value as is, and refuses the publish on the short 'imessage-bridge@' form.
    const { runtimeAccount, secret } = functionRuntimeSettings();
    expect(runtimeAccount).toBe(`imessage-bridge@${PROJECT_ID}.iam.gserviceaccount.com`);
    const member = `--member=serviceAccount:${runtimeAccount}`;
    const grants = commands.filter((command) => command.includes('add-iam-policy-binding'));
    expect(grants).toEqual([
      ['gcloud', 'projects', 'add-iam-policy-binding', PROJECT_ID, member, '--role=roles/datastore.user', '--condition=None'],
      ['gcloud', 'projects', 'add-iam-policy-binding', PROJECT_ID, member, '--role=roles/firebaseauth.viewer', '--condition=None'],
      ['gcloud', 'secrets', 'add-iam-policy-binding', secret, member, '--role=roles/secretmanager.secretAccessor', `--project=${PROJECT_ID}`],
      [
        ...['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding', runtimeAccount, member],
        ...['--role=roles/iam.serviceAccountTokenCreator', `--project=${PROJECT_ID}`],
      ],
    ]);
    // And the grants come before the publish, so the function has its account and roles when it first serves.
    const publish = commands.findIndex((command) => command[0] === 'firebase' && command[1] === 'deploy');
    expect(Math.max(...grants.map((grant) => commands.indexOf(grant)))).toBeLessThan(publish);
    expect(commands.flat().join(' ')).not.toContain('compute@developer.gserviceaccount.com');
    expect(commands).toContainEqual(expect.arrayContaining(['gcloud', 'firestore', 'ttls', 'update', '--enable-ttl']));
    expect(commands).toContainEqual(expect.arrayContaining(['firebase', 'functions:artifacts:setpolicy']));

    // And the grants are add-bindings (no set-policy, no condition), so a second run plans and leaves the same bindings.
    expect(commands.flat()).not.toContain('set-iam-policy');
    expect(deployCommands(PROJECT_ID)).toEqual(commands);
  },
);

test('a deploy publishes none of the emulator suite\'s Hosting fixtures, which the Hosting emulator still serves', async () => {
  // Given the Hosting public directory holds the emulator suite's fixtures.
  const { hosting } = firebaseConfig();
  const files = readdirSync(join(REPO_ROOT, hosting.public), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  const all = files.map((entry) => relative(join(REPO_ROOT, hosting.public), join(entry.parentPath, entry.name)));
  expect(all.filter((file) => file.startsWith(FIXTURE_DIR)).length).toBeGreaterThan(0);

  // When the files a deploy uploads are listed as the firebase CLI lists them: every file in `public` but those `ignore`
  // matches.
  const published = all.filter((file) => !hosting.ignore.some((pattern) => matchesGlob(file, pattern)));

  // Then none of them is a fixture.
  expect(published.filter((file) => file.startsWith(FIXTURE_DIR))).toEqual([]);
  // And the Hosting emulator, which serves every file in `public`, still serves one.
  expect((await fetch(emulatorFixture('client.json'))).status).toBe(200);
});

test('a deploy targets the project passed to it, else the default project, else stops with how to set one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'firebaserc-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const rcPath = join(dir, '.firebaserc');
  expect(() => resolveProjectId(undefined, rcPath)).toThrow('firebase use --add <your-project-id>');
  writeFileSync(rcPath, JSON.stringify({ projects: { default: 'owner-default-5678' } }));
  expect(resolveProjectId(undefined, rcPath)).toBe('owner-default-5678');
  expect(resolveProjectId('owner-bridge-1234', rcPath)).toBe('owner-bridge-1234');
});

// firebase-tools prompts for a param missing from the .env file even when it has a default, and refuses outright
// when it can't prompt (no terminal), so the deploy must write a value for every param the function declares.
test('a deploy writes a value for every param the function declares, so the publish never stops to ask for one', () => {
  const { defaults, forced } = deployParams('owner-bridge-1234', 'owner-uid-5678');
  const written: Record<string, string> = { ...defaults, ...forced };
  const declared = functionParams();
  expect(Object.keys(written).sort()).toEqual(declared.map(({ name }) => name).sort());
  // Each default matches the one in src/index.ts, and the per-project values are the project's own.
  for (const { name, fallback } of declared) {
    if (fallback !== undefined) expect(written[name]).toBe(fallback);
  }
  expect(defaults.PUBLIC_URL).toBe('https://owner-bridge-1234.web.app');
  expect(forced).toEqual({ OWNER_UID: 'owner-uid-5678' });
});

// The emulator suite runs the bridge from the deploy configuration: one firebase.json, whose functions source
// is the generated (built) directory and whose Hosting sends the domain root to the api function.
function expectEmulatorsRunDeployConfiguration(): void {
  expect(existsSync(join(DEPLOY_DIR, 'lib', 'index.js'))).toBe(true);
  expect(existsSync(join(DEPLOY_DIR, 'pnpm-lock.yaml'))).toBe(true);
  const firebase = firebaseConfig();
  expect(firebase.functions.map(({ source }) => source)).toEqual([relative(REPO_ROOT, DEPLOY_DIR)]);
  expect(firebase.hosting.rewrites.map((rewrite) => [rewrite.source, rewrite.function.functionId])).toEqual([
    ['/.well-known/**', 'api'],
    ['**', 'api'],
  ]);
  expect(deployCommands(PROJECT_ID)).toContainEqual(['firebase', 'deploy', '--only', 'functions,firestore:rules,hosting', '--project', PROJECT_ID]);
}

// The runtime service account the built function declares, read as the deploy's discovery reads it (firebase-tools
// loads the generated source with GCLOUD_PROJECT set to the project), and the signing secret src/index.ts declares.
function functionRuntimeSettings(): { runtimeAccount: string; secret: string } {
  const probe = "const { api } = await import('./lib/index.js'); console.log(JSON.stringify(api.__endpoint.serviceAccountEmail)); process.exit(0);";
  const declared = execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
    cwd: DEPLOY_DIR,
    env: { ...process.env, GCLOUD_PROJECT: PROJECT_ID },
    encoding: 'utf8',
  });
  const runtimeAccount: unknown = JSON.parse(declared.trim().split('\n').at(-1) ?? 'null');
  const source = readFileSync(join(REPO_ROOT, 'packages/function/src/index.ts'), 'utf8');
  const secret = source.match(/defineSecret\('(\w+)'\)/)?.[1];
  assert(typeof runtimeAccount === 'string' && secret, 'the function declares a runtime service account and the signing secret');
  return { runtimeAccount, secret };
}

// The non-secret params src/index.ts declares (defineString, defineInt, ...), each with its default if it has one.
function functionParams(): { name: string; fallback?: string }[] {
  const source = readFileSync(join(REPO_ROOT, 'packages/function/src/index.ts'), 'utf8');
  const declared = [...source.matchAll(/define(?!Secret)\w+\('(\w+)'(?:, \{[^}]*?default: ([^,}\s]+))?/g)];
  assert(declared.length > 0, 'src/index.ts declares its params');
  return declared.map(([, name = '', fallback]) => ({ name, fallback: fallback?.replace(/^'|'$/g, '') }));
}

function firebaseConfig(): FirebaseConfig {
  return JSON.parse(readFileSync(join(REPO_ROOT, 'firebase.json'), 'utf8')) as FirebaseConfig;
}
