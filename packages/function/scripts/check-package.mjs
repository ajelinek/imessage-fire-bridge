// Packaging gate (root `pnpm run check:package`): proves the generated functions source installs from its
// own lockfile, as Cloud Build will. Copies dist/function without node_modules or config files into a temp
// directory outside the workspace and runs a frozen install there, production-only and full. Each copy must also carry
// the bridge's skills (F022): exactly the files in packages/function/skills, byte for byte.
// Offline-preferred: only packages missing from the local store are fetched (npm registry).
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { CONFIG_FILE, DEPLOY_DIR, REPO_ROOT } from './package.mjs';

const INSTALLS = [['--prod'], []];
const SKILLS = 'skills';
const REPO_SKILLS = join(REPO_ROOT, 'packages', 'function', SKILLS);
// `pnpm run` exports the workspace's settings (overrides, injectWorkspacePackages...) as npm_config_* vars;
// drop them so the install sees only the generated directory's own config, as Cloud Build does.
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(npm|pnpm)_config_/i.test(key)));

if (!existsSync(join(DEPLOY_DIR, 'pnpm-lock.yaml'))) throw new Error('check-package: no generated lockfile; run `pnpm run package` first');
for (const flags of INSTALLS) frozenInstall(flags);

function frozenInstall(flags) {
  const copy = mkdtempSync(join(tmpdir(), 'bridge-function-'));
  try {
    cpSync(DEPLOY_DIR, copy, { recursive: true, filter: (path) => path === DEPLOY_DIR || !(basename(path) === 'node_modules' || CONFIG_FILE.test(basename(path))) });
    const args = ['install', '--frozen-lockfile', '--prefer-offline', ...flags];
    execFileSync('pnpm', args, { cwd: copy, env: CLEAN_ENV, stdio: 'inherit' });
    console.log(`check-package: pnpm ${args.join(' ')} passed in a clean copy`);
    expectSkills(join(copy, SKILLS));
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

// Fails unless `dir` holds exactly the repo's skill files (the same relative paths), each byte for byte.
function expectSkills(dir) {
  const expected = skillFiles(REPO_SKILLS);
  const carried = existsSync(dir) ? skillFiles(dir) : [];
  const missingOrChanged = expected.filter((file) => !carried.includes(file) || !readFileSync(join(REPO_SKILLS, file)).equals(readFileSync(join(dir, file))));
  const extra = carried.filter((file) => !expected.includes(file));
  if (missingOrChanged.length > 0 || extra.length > 0) {
    throw new Error(`check-package: the copy's skills differ from packages/function/skills: ${[...missingOrChanged, ...extra].join(', ')}`);
  }
  console.log(`check-package: the copy carries all ${expected.length} skill files byte for byte`);
}

function skillFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}
