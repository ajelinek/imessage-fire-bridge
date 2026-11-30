// Shared guard for scripts that are both importable (side-effect free) and runnable as a CLI.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** True when the module at `moduleUrl` is the script node was started with, through any symlinked path. */
export function isCliEntry(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
}
