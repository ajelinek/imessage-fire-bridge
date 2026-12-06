// Generates the functions source firebase.json points at, for the deploy and the emulator suite alike:
// `pnpm deploy --prod` of the function package (build output, production node_modules and a lockfile
// pinned to the workspace's resolved versions), plus a pnpm-workspace.yaml carrying the workspace's
// ignored builds so Cloud Build's pnpm installs the same tree. Run after `pnpm build` (root `pnpm run package`).
// The directory is gitignored and rebuilt every run; its .env*/.secret* files (emulator-env.mjs and the
// deploy write them, through updateKeys) are carried over so params and the emulator signing key survive a rebuild.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const DEPLOY_DIR = join(REPO_ROOT, 'dist', 'function');
const FUNCTION_PACKAGE = '@imessage-fire-bridge/function';
export const CONFIG_FILE = /^\.(env|secret)/;
// Only this root workspace setting applies to an installed tree. The root overrides are already resolved
// into the lockfile, and pnpm refuses a frozen install whose overrides differ from the lockfile's (none).
const CARRIED_SETTING = 'ignoredBuiltDependencies';

function packageFunction() {
  const configFiles = readConfigFiles();
  rmSync(DEPLOY_DIR, { recursive: true, force: true });
  execFileSync('pnpm', ['--filter', FUNCTION_PACKAGE, 'deploy', '--prod', DEPLOY_DIR], { cwd: REPO_ROOT, stdio: 'inherit' });
  writeFileSync(join(DEPLOY_DIR, 'pnpm-workspace.yaml'), workspaceSettings());
  for (const [name, content] of configFiles) writeFileSync(join(DEPLOY_DIR, name), content, { mode: 0o600 });
}

if (isCliEntry(import.meta.url)) packageFunction();

/**
 * Updates one KEY=value config file in the generated source (name: e.g. `.env.local`): `defaults` fill only missing keys,
 * `forced` always win. Writes (mode 600) and logs the changed keys under `label` only when something changed; never
 * logs values.
 */
export function updateKeys(name, { defaults = {}, forced = {}, label }) {
  const path = join(DEPLOY_DIR, name);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = current.split('\n').filter((line) => line !== '');
  const kept = lines.filter((line) => !Object.hasOwn(forced, keyOf(line)));
  const present = new Set(kept.map(keyOf));
  const added = { ...Object.fromEntries(Object.entries(defaults).filter(([key]) => !present.has(key))), ...forced };
  const changed = Object.keys(added).filter((key) => !lines.includes(`${key}=${added[key]}`));
  if (changed.length === 0) return;
  const next = [...kept, ...Object.entries(added).map(([key, value]) => `${key}=${value}`)];
  writeFileSync(path, `${next.join('\n')}\n`, { mode: 0o600 });
  console.log(`${label}: set ${changed.join(', ')} in ${relative(REPO_ROOT, path)}`);
}

function keyOf(line) {
  return line.split('=', 1)[0];
}

function readConfigFiles() {
  if (!existsSync(DEPLOY_DIR)) return [];
  return readdirSync(DEPLOY_DIR)
    .filter((name) => CONFIG_FILE.test(name))
    .map((name) => [name, readFileSync(join(DEPLOY_DIR, name))]);
}

// The setting's YAML block, copied verbatim from the root pnpm-workspace.yaml (it has no nested blocks).
function workspaceSettings() {
  const lines = readFileSync(join(REPO_ROOT, 'pnpm-workspace.yaml'), 'utf8').split('\n');
  const start = lines.indexOf(`${CARRIED_SETTING}:`);
  if (start === -1) throw new Error(`package: ${CARRIED_SETTING} missing from pnpm-workspace.yaml`);
  const end = lines.findIndex((line, index) => index > start && !line.startsWith(' '));
  return `${lines.slice(start, end === -1 ? undefined : end).join('\n')}\n`;
}
