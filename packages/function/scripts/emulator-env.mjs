// Fills in the functions emulator's gitignored config so a fresh clone runs `pnpm test` with no prompts:
// .env.local (params) and .secret.local (a random OAUTH_SIGNING_KEY), written into the generated functions
// source (dist/function, scripts/package.mjs) that firebase.json points the emulator and the deploy at.
// Defaults fill only missing keys, so an existing PUBLIC_URL or signing key is left alone.
// The emulator always issues short-lived access tokens (ACCESS_TOKEN_TTL_SECONDS is forced to
// EMULATOR_ACCESS_TOKEN_TTL_SECONDS on every run) so tests can watch real expiry and refresh; production
// keeps its 3600 s default from src/index.ts. OWNER_UID is forced to the test suite's fixed owner account.
// Never commit or print either file.
import { randomBytes } from 'node:crypto';
import { isCliEntry } from './cli-entry.mjs';
import { updateKeys } from './package.mjs';

/** The Auth emulator's fixed owner UID: the bridge's pinned owner there, and the account the tests sign in as. */
export const EMULATOR_OWNER_UID = 'emulator-owner';
// Smallest lifetime that keeps the suite stable: every other test uses its access token right after issuance.
const EMULATOR_ACCESS_TOKEN_TTL_SECONDS = '5';
const LABEL = 'emulator-env';

if (isCliEntry(import.meta.url)) {
  updateKeys('.env.local', {
    defaults: { PUBLIC_URL: 'http://127.0.0.1:5002' },
    forced: { ACCESS_TOKEN_TTL_SECONDS: EMULATOR_ACCESS_TOKEN_TTL_SECONDS, OWNER_UID: EMULATOR_OWNER_UID },
    label: LABEL,
  });
  updateKeys('.secret.local', { defaults: { OAUTH_SIGNING_KEY: randomBytes(32).toString('base64url') }, label: LABEL });
}
