// One-command deploy (root `pnpm run deploy [--project <id>]`; the default project is the owner's .firebaserc's).
// Publishes the function, Firestore rules and Hosting (firebase.json's predeploy builds and packages
// dist/function), grants the runtime service account the Token Creator role on itself, then applies the
// policies in deploy-policies.mjs: Firestore TTL, the Auth sign-up lock and the container-image cleanup.
// Every step is idempotent, so the command is safe to re-run.
// Firestore indexes are left out: the CLI 409s recreating the text-search index (D04 section 5).
// Importing this module has no side effects (test/deploy.test.ts reads its plan); only the CLI entry runs it.
// Needs the firebase and gcloud CLIs signed in to the project.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { isCliEntry } from './cli-entry.mjs';
import { DEPLOY_POLICIES } from './deploy-policies.mjs';
import { DEPLOY_DIR, REPO_ROOT } from './package.mjs';

const IDENTITY_TOOLKIT_ADMIN = 'https://identitytoolkit.googleapis.com/admin/v2';
// Lets the function's runtime service account sign the custom tokens /firebase-token mints (on itself only).
const TOKEN_CREATOR_ROLE = 'roles/iam.serviceAccountTokenCreator';

/**
 * The CLI steps, in order: publish, the runtime service account's Token Creator grant (which /firebase-token
 * signs custom tokens with), then the Firestore TTL and container-image cleanup policies.
 */
export function deployCommands(projectId, projectNumber) {
  const { ttl, artifactCleanupDays } = DEPLOY_POLICIES;
  const firestoreDatabase = readRepoJson('firebase.json').firestore[0].database;
  const ttlCommands = ttl.map(({ collectionGroup, field }) => [
    ...['gcloud', 'firestore', 'fields', 'ttls', 'update', field, `--collection-group=${collectionGroup}`, '--enable-ttl'],
    ...[`--database=${firestoreDatabase}`, `--project=${projectId}`, '--quiet'],
  ]);
  // 2nd gen functions run as the default compute service account; add-binding leaves an existing binding as is.
  const runtimeAccount = `${projectNumber}-compute@developer.gserviceaccount.com`;
  return [
    ['firebase', 'deploy', '--only', 'functions,firestore:rules,hosting', '--project', projectId],
    [
      ...['gcloud', 'iam', 'service-accounts', 'add-iam-policy-binding', runtimeAccount],
      ...[`--member=serviceAccount:${runtimeAccount}`, `--role=${TOKEN_CREATOR_ROLE}`, `--project=${projectId}`],
    ],
    ...ttlCommands,
    ['firebase', 'functions:artifacts:setpolicy', '--days', String(artifactCleanupDays), '--force', '--project', projectId],
  ];
}

/** The Identity Toolkit admin `projects.updateConfig` request that applies the Auth policy. */
export function authConfigRequest(projectId) {
  const { authConfig } = DEPLOY_POLICIES;
  const url = new URL(`${IDENTITY_TOOLKIT_ADMIN}/projects/${projectId}/config`);
  url.searchParams.set('updateMask', Object.keys(authConfig).map((key) => `client.permissions.${key}`).join(','));
  return { method: 'PATCH', url, body: { client: { permissions: authConfig } } };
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
  writeParamsIfMissing(projectId);
  for (const [command, ...args] of deployCommands(projectId, projectNumberOf(projectId))) {
    execFileSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  }
  await applyAuthConfig(projectId);
  console.log(`deploy: ${projectId} is live at https://${projectId}.web.app`);
}

// Function params are not secrets, but .env* files are never committed: the deploy writes the default
// PUBLIC_URL into the generated source once, and packaging keeps it (and any owner edits) across rebuilds.
function writeParamsIfMissing(projectId) {
  const path = join(DEPLOY_DIR, `.env.${projectId}`);
  if (existsSync(path)) return;
  mkdirSync(DEPLOY_DIR, { recursive: true });
  writeFileSync(path, `PUBLIC_URL=https://${projectId}.web.app\n`, { mode: 0o600 });
  console.log(`deploy: set PUBLIC_URL in ${relative(REPO_ROOT, path)}`);
}

async function applyAuthConfig(projectId) {
  const { method, url, body } = authConfigRequest(projectId);
  const token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-goog-user-project': projectId };
  const response = await fetch(url, { method, headers, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`deploy: Auth config update failed: HTTP ${response.status} ${await response.text()}`);
  console.log('deploy: Auth sign-up disabled');
}

function projectNumberOf(projectId) {
  return execFileSync('gcloud', ['projects', 'describe', projectId, '--format=value(projectNumber)'], { encoding: 'utf8' }).trim();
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
