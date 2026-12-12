// Where the app's log lines go. Lines never carry tokens, the client registration, or outbox `to`/`text`.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export type Logger = { info(line: string): void; error(line: string): void };

/** Timestamped lines on stdout and stderr, discarded when the LaunchAgent runs the app. */
export const consoleLogger: Logger = {
  info: (line) => console.log(`${stamp()} ${line}`),
  error: (line) => console.error(`${stamp()} ${line}`),
};

// A log past this size is moved aside to `<path>.1` (replacing the one before) and a new one started.
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/**
 * consoleLogger's lines, also appended to the file at `path` with their level, so they outlive a LaunchAgent run.
 * A file that can't be written never stops the app: the console line still goes out.
 */
export function fileLogger(path: string, maxBytes = MAX_LOG_BYTES): Logger {
  const write = (level: 'INFO' | 'ERROR', line: string) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= maxBytes) renameSync(path, `${path}.1`);
      appendFileSync(path, `${stamp()} ${level} ${line}\n`, { mode: 0o600 });
    } catch {
      // Logging must not fail the caller.
    }
  };
  return {
    info: (line) => {
      consoleLogger.info(line);
      write('INFO', line);
    },
    error: (line) => {
      consoleLogger.error(line);
      write('ERROR', line);
    },
  };
}

export function failureLine(action: string, error: unknown): string {
  return `${action} failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** What to do about missing Full Disk Access, as the log, health check and menu say it. */
export const FULL_DISK_ACCESS_FIX = 'turn on Full Disk Access for iMessage Fire Bridge in System Settings › Privacy & Security › Full Disk Access';
// macOS's privacy refusal of the Messages folder: errno codes, never quoting a path.
const NO_ACCESS_CODES: ReadonlySet<unknown> = new Set(['EPERM', 'EACCES']);

/** Whether a failure reading the Messages folder or chat.db is macOS refusing it: no Full Disk Access. */
export function isNoFullDiskAccess(error: unknown): boolean {
  return NO_ACCESS_CODES.has((error as { code?: unknown } | undefined)?.code);
}

/**
 * Why a Messages-folder or chat.db step failed, without its message (node:sqlite's can quote row data): the plain cause
 * for no Full Disk Access or a missing chat.db, else the class, code and SQLite's fixed text for its result code.
 */
export function messagesFailureCause(error: unknown): string {
  const { code, errstr } = (error ?? {}) as { code?: unknown; errstr?: unknown };
  if (isNoFullDiskAccess(error)) return `no Full Disk Access, so macOS refused the Messages folder (${String(code)}): ${FULL_DISK_ACCESS_FIX}`;
  if (code === 'ENOENT') return 'chat.db was not found (ENOENT): open Messages and sign in to iMessage on this Mac';
  const name = error instanceof Error ? error.name : typeof error;
  if (typeof code !== 'string') return name;
  return `${name} (${code}${typeof errstr === 'string' ? `: ${errstr}` : ''})`;
}

function stamp(): string {
  return new Date().toISOString();
}
