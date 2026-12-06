// Runs the owner's captioner on one attachment file (F008, D01 "Understand an image without uploading it"): the file
// stays on this Mac, read only by the captioner the owner chose. The Claude, Codex and OpenCode presets run their CLI
// found on the captioner's search path (the app's PATH and the usual install folders; tests set their own) with an argv
// and no shell, on a private copy of the file: `attachment` plus an allowed extension, in a fresh 0700 folder in the
// temp folder that is the CLI's working folder and is removed once the run ends. Each CLI is locked to that one file
// (no MCP servers, plugins, hooks, shell, web or write tools; OpenCode gets an empty config folder) and runs under
// sandbox-exec denying the home folder's private folders; the file's own path and name reach it nowhere. A custom
// command runs as `/bin/sh -c <command> captioner <path>`,
// every {file} in it replaced first by $1 double-quoted in its own quoting (at the top level or inside one level of
// single or double quotes), so there the path is one double-quoted argument, never part of the command's text; a {file}
// inside $( ), backticks or $'...' is not protected (a known limitation, owner-accepted 2026-12-03). The captioner gets
// the app's environment without DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_*, with PATH the search path, no stdin, a
// neutral working folder (for a custom command, the temp folder) and its own process group, which is killed whole when
// the deadline passes or captioning stops (at once when it stopped before the run started), and for a preset once its
// leader has exited. Exit 0 with output is the caption: trimmed, each run of whitespace made one space, cut to
// MAX_CAPTION_LENGTH; anything else is none. A file not there yet (still
// downloading) is waited for until the deadline. Nothing here logs: the caller logs only a run's outcome, exit code and
// duration, never the path, the command or the output.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cutToLength, MAX_CAPTION_LENGTH } from '../../function/src/api-contract.js';
import type { Captioner, CaptioningChoice } from './captioning-setting.js';
import { readJsonFile } from './json-file.js';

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
/** A captioner whose CLI runs on a private copy of the file. */
type Preset = Exclude<Captioner, 'off' | 'custom'>;
/** A preset and the CLI found for it. */
type PresetCommand = { preset: Preset; cli: string };
/** What a choice runs: the custom command's argv, or a preset's CLI. */
type Command = { argv: string[] } | PresetCommand;
/** Where a process runs: its working folder and environment, and whether its group is killed once its leader closed. */
type Place = { cwd: string; env: NodeJS.ProcessEnv; killOnClose?: boolean };

// The folders the presets' CLIs are installed in, beyond the app's own PATH (a menu-bar app's PATH is the system's).
const INSTALL_FOLDERS = ['.local/bin', '/opt/homebrew/bin', '/usr/local/bin', 'Library/pnpm', '.bun/bin', '.npm-global/bin'];
// The environment variables a captioner never gets: injected libraries and Node or Electron options.
const STRIPPED_VARIABLES = /^(DYLD_|LD_|ELECTRON_)|^NODE_OPTIONS$/;
const MAX_OUTPUT_BYTES = 1_048_576;
const FILE_WAIT_POLL_MS = 1_000;
const PROMPT = 'Describe this attachment in one or two plain sentences for search, including any text visible in it.';
// The extensions a private copy keeps (lower-cased); a copy with any other is plain `attachment`.
const COPY_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.heic', '.heif', '.webp', '.tif', '.tiff', '.bmp', '.pdf']);
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
// The home folders a preset's CLI can neither read nor write: messages, mail, browsing, calendars, contacts, calls,
// notes, iCloud Drive, the owner's files and keys. The keychain stays readable: the CLIs' own sign-in is kept there.
const DENIED_HOME_FOLDERS = [
  'Library/Messages',
  'Library/Mail',
  'Library/Containers/com.apple.mail',
  'Library/Safari',
  'Library/Cookies',
  'Library/Calendars',
  'Library/Application Support/AddressBook',
  'Library/Application Support/CallHistoryDB',
  'Library/Group Containers/group.com.apple.notes',
  'Library/Mobile Documents',
  'Pictures',
  'Desktop',
  'Documents',
  'Downloads',
  '.ssh',
  '.gnupg',
  '.aws',
];
const SANDBOX_PROFILE = [
  '(version 1)',
  '(allow default)',
  `(deny file-read* file-write* ${DENIED_HOME_FOLDERS.map((folder) => `(subpath (string-append (param "HOME") "/${folder}"))`).join(' ')})`,
].join('\n');
// The Codex features turned off: command execution, hooks, plugins, apps, browser and computer use, sub-agents.
const CODEX_DISABLED = ['shell_tool', 'code_mode_host', 'hooks', 'plugins', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'multi_agent'];
// OpenCode's empty config folder beside the copy (so the owner's is not loaded), and its settings: every tool denied.
const OPENCODE_CONFIG_FOLDER = 'config';
const OPENCODE_CONFIG = JSON.stringify({ permission: { '*': 'deny' }, mcp: {}, plugin: [], lsp: false, formatter: false, share: 'disabled', autoupdate: false });
const OPENCODE_SWITCHES = { OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' };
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
  const command = commandFor(file, choice, searchPath);
  if (command === undefined) return none('notFound');
  if (!(await fileAppeared(file, signal, options.fileWaitPollMs ?? FILE_WAIT_POLL_MS))) return none(signal.aborted ? 'timedOut' : 'missingFile');
  try {
    const environment = captionerEnvironment(searchPath);
    const exited = 'argv' in command ? await run(command.argv, { cwd: tmpdir(), env: environment }, signal) : await runPreset(command, file, environment, signal);
    return resultOf(exited, signal);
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

// What this choice runs for the file; undefined when Off, or a preset's CLI is not on the search path.
function commandFor(file: string, { captioner, customCommand }: CaptioningChoice, searchPath: readonly string[]): Command | undefined {
  if (captioner === 'custom') return customCommand === undefined ? undefined : { argv: ['/bin/sh', '-c', withPathArgument(customCommand), 'captioner', file] };
  if (captioner === 'off') return undefined;
  const cli = searchPath.map((folder) => join(folder, captioner)).find(isExecutable);
  return cli === undefined ? undefined : { preset: captioner, cli };
}

// Runs the preset's CLI under the sandbox on a private copy of the file (named attachment plus an allowed extension) in
// a fresh 0700 folder of the temp folder, its working folder, which is removed once the run ends, however it ends.
async function runPreset({ preset, cli }: PresetCommand, file: string, environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Exited> {
  const dir = await mkdtemp(join(tmpdir(), 'caption-'));
  try {
    const extension = extname(file).toLowerCase();
    const name = `attachment${COPY_EXTENSIONS.has(extension) ? extension : ''}`;
    await copyFile(file, join(dir, name));
    if (preset === 'opencode') await mkdir(join(dir, OPENCODE_CONFIG_FOLDER));
    const { args, env } = presetArguments(preset, dir, name);
    const argv = [SANDBOX_EXEC, '-D', `HOME=${homedir()}`, '-p', SANDBOX_PROFILE, cli, ...args];
    return await run(argv, { cwd: dir, env: { ...environment, ...env }, killOnClose: true }, signal);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The preset's arguments for the copy with this name in this folder, each CLI locked to that one file, and the
// variables it adds to the environment.
function presetArguments(preset: Preset, dir: string, name: string): { args: string[]; env?: NodeJS.ProcessEnv } {
  if (preset === 'claude') {
    const locked = ['--safe-mode', '--restricted', '--strict-mcp-config', '--tools', 'Read', '--allowedTools', `Read(./${name})`, '--permission-mode', 'dontAsk'];
    return { args: ['-p', `${PROMPT} The file is ./${name}.`, ...locked, '--permission-prompts', 'none', '--no-session-persistence', '--disable-slash-commands', '--output-format', 'text'] };
  }
  if (preset === 'codex') {
    const locked = ['--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', ...CODEX_DISABLED.flatMap((feature) => ['--disable', feature])];
    return { args: ['exec', '--skip-git-repo-check', ...locked, '-c', 'web_search="disabled"', '--color', 'never', '-C', dir, '-i', name, '--', PROMPT] };
  }
  const env = { XDG_CONFIG_HOME: join(dir, OPENCODE_CONFIG_FOLDER), OPENCODE_CONFIG_CONTENT: OPENCODE_CONFIG, ...OPENCODE_SWITCHES };
  return { args: ['run', '--standalone', '--archived', ...opencodeModel(), '--file', name, '--', PROMPT], env };
}

// The owner's OpenCode model as `--model <model>` (its run cannot see the owner's config, so it would use its own
// default); none without one, or for one that would read as an option.
function opencodeModel(): string[] {
  const configHome = process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config');
  const model = readJsonFile(join(configHome, 'opencode', 'opencode.json'))?.['model'];
  return typeof model === 'string' && /^[^-]/.test(model) ? ['--model', model] : [];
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

// Runs the argv in its own process group in this place, collecting its output up to the cap; the whole group is killed
// when the signal aborts, the output passes the cap, or (killOnClose, for presets) the leader has closed.
function run([command, ...args]: string[], { cwd, env, killOnClose }: Place, signal: AbortSignal): Promise<Exited> {
  return new Promise((resolve, reject) => {
    const child = spawn(command as string, args, { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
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
    // For a preset, no member of its group outlives the run once the leader has closed (its folder goes only after it).
    child.on('close', (code) => {
      signal.removeEventListener('abort', kill);
      if (killOnClose) kill();
      resolve({ code, output: Buffer.concat(chunks).toString('utf8'), overflowed });
    });
  });
}

// The app's environment without the stripped variables, with PATH the search path.
function captionerEnvironment(searchPath: readonly string[]): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !STRIPPED_VARIABLES.test(name));
  return { ...Object.fromEntries(kept), PATH: searchPath.join(delimiter) };
}
