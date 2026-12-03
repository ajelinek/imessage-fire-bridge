// Runs the owner's captioner on one attachment file (F008, D01 "Understand an image without uploading it"): the file
// stays on this Mac, read only by the captioner the owner chose. The Claude and Codex presets run their CLI found on the
// captioner's search path (the app's PATH and the usual install folders; tests set their own) with an argv and no
// shell, the file's path one argument of its own; a custom command runs as `/bin/sh -c <command> captioner <path>`,
// every {file} in it replaced first by $1 double-quoted in its own quoting (at the top level or inside one level of
// single or double quotes), so there the path is one double-quoted argument, never part of the command's text; a {file}
// inside $( ), backticks or $'...' is not protected (a known limitation, owner-accepted 2026-12-03). The captioner gets
// the app's environment without DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_*, with PATH the search path, no stdin, a
// neutral working folder (the temp folder) and its own process group, which is killed whole when the deadline passes or
// captioning stops (at once when it stopped before the run started). Exit 0 with output is the caption: trimmed, each
// run of whitespace made one space, cut to MAX_CAPTION_LENGTH; anything else is none. A file not there yet (still
// downloading) is waited for until the deadline. Nothing here logs: the caller logs only a run's outcome, exit code and
// duration, never the path, the command or the output.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cutToLength, MAX_CAPTION_LENGTH } from '../../function/src/api-contract.js';
import type { CaptioningChoice } from './captioning-setting.js';

/** Where the presets' CLIs are looked for (the default search path when omitted), and how often a missing file is checked. */
export type CaptionerOptions = { searchPath?: readonly string[]; fileWaitPollMs?: number };
/**
 * How a run ended: with a caption, or not: exited non-zero, printed nothing, ran past the deadline, its CLI not found,
 * printed more than the output cap, its file never appeared, or it could not be started.
 */
export type CaptionOutcome = 'captioned' | 'exited' | 'empty' | 'timedOut' | 'notFound' | 'outputTooLong' | 'missingFile' | 'failed';
/** One run: its caption (none unless captioned), how it ended, its exit code when it exited, and how long it took. */
export type CaptionRun = { caption: string | undefined; outcome: CaptionOutcome; exitCode?: number; durationMs: number };
/** A run's result before its duration is added. */
type RunResult = Omit<CaptionRun, 'durationMs'>;
/** What a run's process ended with: its exit code (null when killed), the output it printed, and whether it was cut. */
type Exited = { code: number | null; output: string; overflowed: boolean };

// The folders the presets' CLIs are installed in, beyond the app's own PATH (a menu-bar app's PATH is the system's).
const INSTALL_FOLDERS = ['.local/bin', '/opt/homebrew/bin', '/usr/local/bin', 'Library/pnpm', '.bun/bin', '.npm-global/bin'];
// The environment variables a captioner never gets: injected libraries and Node or Electron options.
const STRIPPED_VARIABLES = /^(DYLD_|LD_|ELECTRON_)|^NODE_OPTIONS$/;
const MAX_OUTPUT_BYTES = 1_048_576;
const FILE_WAIT_POLL_MS = 1_000;
const PROMPT = 'Describe this attachment in one or two plain sentences for search, including any text visible in it.';
// What {file} becomes in each quoting it may stand in: $1, always double-quoted (closing and reopening single quotes).
const PATH_ARGUMENT = { none: '"$1"', single: `'"$1"'`, double: '$1' } as const;

/** The shell quoting a point in a custom command is in. */
type Quoting = keyof typeof PATH_ARGUMENT;

/** Captions this attachment file with the owner's chosen captioner, before the signal aborts (then killed, no caption). */
export async function runCaptioner(path: string, choice: CaptioningChoice, signal: AbortSignal, options: CaptionerOptions = {}): Promise<CaptionRun> {
  const startedAt = Date.now();
  const file = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  return { ...(await captionResult(file, choice, signal, options)), durationMs: Date.now() - startedAt };
}

// How captioning this file went: its CLI found (or the custom command), the file there, and the run's own result.
async function captionResult(file: string, choice: CaptioningChoice, signal: AbortSignal, options: CaptionerOptions): Promise<RunResult> {
  const searchPath = options.searchPath ?? defaultSearchPath();
  const argv = commandFor(file, choice, searchPath);
  if (argv === undefined) return none('notFound');
  if (!(await fileAppeared(file, signal, options.fileWaitPollMs ?? FILE_WAIT_POLL_MS))) return none(signal.aborted ? 'timedOut' : 'missingFile');
  try {
    return resultOf(await run(argv, searchPath, signal), signal);
  } catch {
    return none('failed');
  }
}

// A run's result from how its process ended: past the deadline, over the output cap, killed or non-zero, empty, or its
// output as the caption (trimmed, whitespace runs made one space, cut to the limit).
function resultOf({ code, output, overflowed }: Exited, signal: AbortSignal): RunResult {
  if (signal.aborted) return none('timedOut');
  if (overflowed) return none('outputTooLong');
  if (code === null) return none('failed');
  if (code !== 0) return { ...none('exited'), exitCode: code };
  const caption = cutToLength(output.trim().replace(/\s+/g, ' '), MAX_CAPTION_LENGTH);
  return caption === '' ? { ...none('empty'), exitCode: 0 } : { caption, outcome: 'captioned', exitCode: 0 };
}

// A result with no caption.
function none(outcome: Exclude<CaptionOutcome, 'captioned'>): RunResult {
  return { caption: undefined, outcome };
}

// The app's PATH, then the usual install folders (relative ones under the home folder).
function defaultSearchPath(): string[] {
  const folders = INSTALL_FOLDERS.map((folder) => (folder.startsWith('/') ? folder : join(homedir(), folder)));
  return [...(process.env['PATH'] ?? '').split(delimiter).filter(Boolean), ...folders];
}

// The argv this choice runs for the file; undefined when Off, or a preset's CLI is not on the search path.
function commandFor(file: string, { captioner, customCommand }: CaptioningChoice, searchPath: readonly string[]): string[] | undefined {
  if (captioner === 'custom') return customCommand === undefined ? undefined : ['/bin/sh', '-c', withPathArgument(customCommand), 'captioner', file];
  if (captioner === 'off') return undefined;
  const cli = searchPath.map((folder) => join(folder, captioner)).find(isExecutable);
  if (cli === undefined) return undefined;
  if (captioner === 'claude') return [cli, '-p', '--output-format', 'text', '--allowedTools', 'Read', '--add-dir', dirname(file), `${PROMPT} The file: ${file}`];
  return [cli, 'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-i', file, PROMPT];
}

// The custom command with each {file} made $1, always double-quoted: read left to right, tracking the shell's quoting,
// so the shell never splits, pattern-expands or leaves literal the path's own text, wherever the placeholder stands.
function withPathArgument(command: string): string {
  let quoting: Quoting = 'none';
  let written = '';
  for (let at = 0; at < command.length; ) {
    const token = tokenAt(command, at, quoting);
    written += token === '{file}' ? PATH_ARGUMENT[quoting] : token;
    quoting = quotingAfter(token, quoting);
    at += token.length;
  }
  return written;
}

// The command's token here: the placeholder, a backslash with the character it escapes (outside single quotes, where a
// backslash is literal), or one character.
function tokenAt(command: string, at: number, quoting: Quoting): string {
  if (command.startsWith('{file}', at)) return '{file}';
  if (command[at] === '\\' && quoting !== 'single') return command.slice(at, at + 2);
  return command[at] as string;
}

// The quoting after this token: a quote opens its kind or closes it, and is literal inside the other kind.
function quotingAfter(token: string, quoting: Quoting): Quoting {
  if (token === "'" && quoting !== 'double') return quoting === 'single' ? 'none' : 'single';
  if (token === '"' && quoting !== 'single') return quoting === 'double' ? 'none' : 'double';
  return quoting;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Whether the file is there, checked until it is or the signal aborts.
async function fileAppeared(file: string, signal: AbortSignal, pollMs: number): Promise<boolean> {
  while (!existsSync(file)) {
    if (signal.aborted) return false;
    try {
      await delay(pollMs, undefined, { signal });
    } catch {
      return false;
    }
  }
  return true;
}

// Runs the argv in its own process group with the stripped environment, collecting its output up to the cap; the
// whole group is killed when the signal aborts or the output passes the cap.
function run([command, ...args]: string[], searchPath: readonly string[], signal: AbortSignal): Promise<Exited> {
  return new Promise((resolve, reject) => {
    const child = spawn(command as string, args, { cwd: tmpdir(), env: captionerEnvironment(searchPath), stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflowed = false;
    // The group outlives its leader while a child it started lives (and may hold the output open), so it is killed even
    // once the leader exited; a group already gone (ESRCH) has nothing left to kill.
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // The whole group is gone already.
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        overflowed = true;
        kill();
      } else chunks.push(chunk);
    });
    signal.addEventListener('abort', kill, { once: true });
    // Captioning that stopped before the run started never fires 'abort' again.
    if (signal.aborted) kill();
    child.on('error', reject);
    child.on('close', (code) => {
      signal.removeEventListener('abort', kill);
      resolve({ code, output: Buffer.concat(chunks).toString('utf8'), overflowed });
    });
  });
}

// The app's environment without the stripped variables, with PATH the search path.
function captionerEnvironment(searchPath: readonly string[]): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !STRIPPED_VARIABLES.test(name));
  return { ...Object.fromEntries(kept), PATH: searchPath.join(delimiter) };
}
