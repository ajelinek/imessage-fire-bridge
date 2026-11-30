// Fills in the functions emulator's gitignored config so a fresh clone runs `pnpm test` with no prompts:
// .env.local (params) and .secret.local (a random OAUTH_SIGNING_KEY), written into the generated functions
// source (dist/function, scripts/package.mjs) that firebase.json points the emulator and the deploy at.
// Defaults fill only missing keys, so an existing PUBLIC_URL or signing key is left alone.
// The emulator always issues short-lived access tokens (ACCESS_TOKEN_TTL_SECONDS is forced to
// EMULATOR_ACCESS_TOKEN_TTL_SECONDS on every run) so tests can watch real expiry and refresh; production
// keeps its 3600 s default from src/index.ts.
// Never commit or print either file.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DEPLOY_DIR, REPO_ROOT } from './package.mjs';

// Smallest lifetime that keeps the suite stable: every other test uses its access token right after issuance.
const EMULATOR_ACCESS_TOKEN_TTL_SECONDS = '5';

updateKeys('.env.local', {
  defaults: { PUBLIC_URL: 'http://127.0.0.1:5002' },
  forced: { ACCESS_TOKEN_TTL_SECONDS: EMULATOR_ACCESS_TOKEN_TTL_SECONDS },
});
updateKeys('.secret.local', { defaults: { OAUTH_SIGNING_KEY: randomBytes(32).toString('base64url') } });

function updateKeys(name, { defaults, forced = {} }) {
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
  console.log(`emulator-env: set ${changed.join(', ')} in ${relative(REPO_ROOT, path)}`);
}

function keyOf(line) {
  return line.split('=', 1)[0];
}
