// Generates the functions source firebase.json points at, for the deploy and the emulator suite alike:
// `pnpm deploy --prod` of the function package (build output, production node_modules and a lockfile
// pinned to the workspace's resolved versions), plus a pnpm-workspace.yaml carrying the workspace's
// ignored builds so Cloud Build's pnpm installs the same tree. Run after `pnpm build` (root `pnpm run package`).
// The directory is gitignored and rebuilt every run; its .env*/.secret* files (emulator-env.mjs and the
// deploy write them) are carried over so params and the emulator signing key survive a rebuild.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
export const DEPLOY_DIR = join(REPO_ROOT, 'dist', 'function');
const FUNCTION_PACKAGE = '@imessage-fire-bridge/function';
export const CONFIG_FILE = /^\.(env|secret)/;
// Only this root workspace setting applies to an installed tree. The root overrides are already resolved
// into the lockfile, and pnpm refuses a frozen install whose overrides differ from the lockfile's (none).
const CARRIED_SETTING = 'ignoredBuiltDependencies';

export function packageFunction() {
  const configFiles = readConfigFiles();
  rmSync(DEPLOY_DIR, { recursive: true, force: true });
  execFileSync('pnpm', ['--filter', FUNCTION_PACKAGE, 'deploy', '--prod', DEPLOY_DIR], { cwd: REPO_ROOT, stdio: 'inherit' });
  writeFileSync(join(DEPLOY_DIR, 'pnpm-workspace.yaml'), workspaceSettings());
  for (const [name, content] of configFiles) writeFileSync(join(DEPLOY_DIR, name), content, { mode: 0o600 });
}

if (isCliEntry(import.meta.url)) packageFunction();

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
