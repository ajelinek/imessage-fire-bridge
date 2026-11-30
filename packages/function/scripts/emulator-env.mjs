// Fills in the functions emulator's gitignored config so a fresh clone runs `pnpm test` with no prompts:
// .env.local (params) and .secret.local (a random OAUTH_SIGNING_KEY). Keys already set are left alone.
// Never commit or print either file.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packageDir = fileURLToPath(new URL('..', import.meta.url));

ensureKeys('.env.local', { PUBLIC_URL: 'http://127.0.0.1:5002', ACCESS_TOKEN_TTL_SECONDS: '3600' });
ensureKeys('.secret.local', { OAUTH_SIGNING_KEY: randomBytes(32).toString('base64url') });

function ensureKeys(name, defaults) {
  const path = `${packageDir}${name}`;
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const missing = Object.keys(defaults).filter((key) => !new RegExp(`^${key}=`, 'm').test(current));
  if (missing.length === 0) return;
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  appendFileSync(path, separator + missing.map((key) => `${key}=${defaults[key]}\n`).join(''), { mode: 0o600 });
  console.log(`emulator-env: set ${missing.join(', ')} in packages/function/${name}`);
}
