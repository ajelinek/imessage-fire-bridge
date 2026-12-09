// One-command deploy (root `pnpm run deploy [--project <id>]`; the default project is the owner's .firebaserc's).
// In order: turns Auth sign-up off, pins the only Auth user's UID as OWNER_UID, creates the function's own service
// account and grants its roles, publishes the function, Firestore rules and Hosting (firebase.json's predeploy
// builds and packages dist/function), then applies the Firestore TTL and container-image cleanup policies.
// Every step is idempotent, so the command is safe to re-run.
// Firestore indexes are left out: the CLI 409s recreating the text-search index (D04 section 5).
// Importing this module has no side effects (test/deploy.test.ts reads its plan); only the CLI entry runs it.
// Needs the firebase and gcloud CLIs signed in to the project.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isCliEntry } from './cli-entry.mjs';
import { DEPLOY_POLICIES } from './deploy-policies.mjs';
import { DEPLOY_DIR, REPO_ROOT, updateKeys } from './package.mjs';

const IDENTITY_TOOLKIT = 'https://identitytoolkit.googleapis.com';
// The function's runtime service account id; src/index.ts names the same one (`serviceAccount: 'imessage-bridge@'`).
const RUNTIME_ACCOUNT_ID = 'imessage-bridge';
const SIGNING_SECRET = 'OAUTH_SIGNING_KEY';

/**
 * The CLI steps after the runtime account exists, in order: its four role grants (Firestore; reading users for
 * refresh and revocation checks; the signing secret; Token Creator on itself, which /firebase-token signs custom
 * tokens with), the publish, then the Firestore TTL and container-image cleanup policies.
 */
export function deployCommands(projectId) {
  const { ttl, artifactCleanupDays } = DEPLOY_POLICIES;
  const firestoreDatabase = readRepoJson('firebase.json').firestore[0].database;
  const ttlCommands = ttl.map(({ collectionGroup, field }) => [
    ...['gcloud', 'firestore', 'fields', 'ttls', 'update', field, `--collection-group=${collectionGroup}`, '--enable-ttl'],
    ...[`--database=${firestoreDatabase}`, `--project=${projectId}`, '--quiet'],
  ]);
  // add-binding leaves an existing binding as is; --condition=None keeps gcloud from prompting for one.
  const runtimeAccount = runtimeAccountOf(projectId);
  const member = `--member=serviceAccount:${runtimeAccount}`;
  return [
    ['gcloud', 'projects', 'add-iam-policy-binding', projectId, member, '--role=roles/datastore.user', '--condition=None'],
    ['gcloud', 'projects', 'add-iam-policy-binding', projectId, member, '--role=roles/firebaseauth.viewer', '--condition=None'],
    ['gcloud', 'secrets', 'add-iam-policy-binding', SIGNING_SECRET, member, '--role=roles/secretmanager.secretAccessor', `--project=${projectId}`],
    [
      ...['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding', runtimeAccount, member],
      ...['--role=roles/iam.serviceAccountTokenCreator', `--project=${projectId}`],
    ],
    ['firebase', 'deploy', '--only', 'functions,firestore:rules,hosting', '--project', projectId],
    ...ttlCommands,
    ['firebase', 'functions:artifacts:setpolicy', '--days', String(artifactCleanupDays), '--force', '--project', projectId],
  ];
}

/** The Identity Toolkit admin `projects.updateConfig` request that applies the Auth policy. */
export function authConfigRequest(projectId) {
  const { authConfig } = DEPLOY_POLICIES;
  const url = new URL(`${IDENTITY_TOOLKIT}/admin/v2/projects/${projectId}/config`);
  url.searchParams.set('updateMask', Object.keys(authConfig).map((key) => `client.permissions.${key}`).join(','));
  return { method: 'PATCH', url, body: { client: { permissions: authConfig } } };
}

/** The Identity Toolkit `accounts:batchGet` request that lists the project's Auth users: two are enough to refuse. */
export function ownerLookupRequest(projectId) {
  const url = new URL(`${IDENTITY_TOOLKIT}/v1/projects/${projectId}/accounts:batchGet`);
  url.searchParams.set('maxResults', '2');
  return { method: 'GET', url };
}

/** The owner's UID from the listed users (`users` is absent when there are none): the bridge has exactly one owner. */
export function ownerUidOf(users = []) {
  if (users.length === 0) {
    throw new Error('deploy: Authentication has no users. Add your Google account first (docs/SETUP.md step 6), then deploy again.');
  }
  if (users.length > 1) {
    throw new Error(
      'deploy: Authentication has more than one user, and the bridge has exactly one owner. Delete the extra accounts in Authentication > Users, then deploy again.',
    );
  }
  return users[0].localId;
}

/**
 * The Firebase project a command acts on: `project` (its --project) when given, else the default project the owner
 * set with `firebase use --add` (.firebaserc, gitignored; `rcPath` only for tests). The Mac app's production build
 * resolves it the same way.
 */
export function resolveProjectId(project, rcPath = join(REPO_ROOT, '.firebaserc')) {
  if (project) return project;
  const fallback = existsSync(rcPath) ? JSON.parse(readFileSync(rcPath, 'utf8')).projects?.default : undefined;
  if (fallback) return fallback;
  throw new Error('No Firebase project: pass --project <your-project-id>, or run `firebase use --add <your-project-id>` once (docs/SETUP.md step 5).');
}

if (isCliEntry(import.meta.url)) await deploy(projectFromArgs());

async function deploy(projectId) {
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
  // Sign-up goes off before anything is published, so the site's public API key never goes live with it on.
  await identityToolkit(authConfigRequest(projectId), projectId, token);
  console.log('deploy: Auth sign-up disabled');
  const { users } = await identityToolkit(ownerLookupRequest(projectId), projectId, token);
  writeParams(projectId, ownerUidOf(users));
  ensureRuntimeAccount(projectId);
  for (const [command, ...args] of deployCommands(projectId)) {
    execFileSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  }
  console.log(`deploy: ${projectId} is live at https://${projectId}.web.app`);
}

/**
 * The function's params (src/index.ts) for `.env.<projectId>`: `defaults` fill only missing keys, so an owner's own
 * value stays; OWNER_UID is re-pinned on every deploy. Every param needs a value here, even one with a default in
 * src/index.ts: firebase-tools otherwise prompts for it, and refuses the deploy where it can't prompt.
 */
export function deployParams(projectId, ownerUid) {
  return {
    defaults: { PUBLIC_URL: `https://${projectId}.web.app`, ACCESS_TOKEN_TTL_SECONDS: '3600' },
    forced: { OWNER_UID: ownerUid },
  };
}

// Function params are not secrets, but .env* files are never committed: they live in the generated source, and
// packaging keeps them across rebuilds.
function writeParams(projectId, ownerUid) {
  mkdirSync(DEPLOY_DIR, { recursive: true });
  updateKeys(`.env.${projectId}`, { ...deployParams(projectId, ownerUid), label: 'deploy' });
}

async function identityToolkit({ method, url, body }, projectId, token) {
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-goog-user-project': projectId };
  const response = await fetch(url, { method, headers, body: body && JSON.stringify(body) });
  if (!response.ok) throw new Error(`deploy: ${method} ${url.pathname} failed: HTTP ${response.status} ${await response.text()}`);
  return response.json();
}

function ensureRuntimeAccount(projectId) {
  const project = `--project=${projectId}`;
  try {
    execFileSync('gcloud', ['iam', 'service-accounts', 'describe', runtimeAccountOf(projectId), project], { stdio: 'ignore' });
  } catch {
    const create = ['iam', 'service-accounts', 'create', RUNTIME_ACCOUNT_ID, '--display-name=iMessage Fire Bridge function', project];
    execFileSync('gcloud', create, { cwd: REPO_ROOT, stdio: 'inherit' });
  }
}

function runtimeAccountOf(projectId) {
  return `${RUNTIME_ACCOUNT_ID}@${projectId}.iam.gserviceaccount.com`;
}

function projectFromArgs() {
  // pnpm may pass a `--` separator through to the script.
  const args = process.argv.slice(2).filter((arg) => arg !== '--');
  const { values } = parseArgs({ args, options: { project: { type: 'string' } } });
  return resolveProjectId(values.project);
}

function readRepoJson(name) {
  return JSON.parse(readFileSync(join(REPO_ROOT, name), 'utf8'));
}
