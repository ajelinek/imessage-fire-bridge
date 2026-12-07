// Runs the owner's chosen captioner on one attachment file, which never leaves this Mac. A preset's CLI runs sandboxed on a
// private copy in a fresh 0700 temp folder, locked to that one file; a custom command gets the path only as a quoted $1.
// Each run's process group is killed whole at the deadline. Nothing here logs; callers never log the path, command or output.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cutToLength, MAX_CAPTION_LENGTH } from '../../function/src/api-contract.js';
import type { Captioner, CaptioningChoice } from './captioning-setting.js';
import { readJsonFile } from './json-file.js';

/** Tests override the CLI search path and the missing-file poll interval. */
export type CaptionerOptions = { searchPath?: readonly string[]; fileWaitPollMs?: number };
export type CaptionOutcome = 'captioned' | 'exited' | 'empty' | 'timedOut' | 'notFound' | 'outputTooLong' | 'missingFile' | 'failed';
/** caption is set only when the outcome is captioned. */
export type CaptionRun = { caption: string | undefined; outcome: CaptionOutcome; exitCode?: number; durationMs: number };
type RunResult = Omit<CaptionRun, 'durationMs'>;
/** code is null when the process was killed; overflowed means the output passed the cap. */
type Exited = { code: number | null; output: string; overflowed: boolean };
type Preset = Exclude<Captioner, 'off' | 'custom'>;
type PresetCommand = { preset: Preset; cli: string };
type Command = { argv: string[] } | PresetCommand;
/** killOnClose kills the whole process group once its leader has closed. */
type Place = { cwd: string; env: NodeJS.ProcessEnv; killOnClose?: boolean };

// Install folders beyond the app's own PATH, which for a menu-bar app is only the system's.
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

// Only a clean exit with output yields a caption: trimmed, whitespace runs made one space, cut to the limit.
function resultOf({ code, output, overflowed }: Exited, signal: AbortSignal): RunResult {
  if (signal.aborted) return none('timedOut');
  if (overflowed) return none('outputTooLong');
  if (code === null) return none('failed');
  if (code !== 0) return { ...none('exited'), exitCode: code };
  const caption = cutToLength(output.trim().replace(/\s+/g, ' '), MAX_CAPTION_LENGTH);
  return caption === '' ? { ...none('empty'), exitCode: 0 } : { caption, outcome: 'captioned', exitCode: 0 };
}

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

// The CLI never sees the file's real path or name: it gets a copy in a fresh 0700 temp folder, removed however the run ends.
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

// Each CLI is locked to reading that one file: no MCP servers, plugins, hooks, shell, web or write tools.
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

// Passes the owner's OpenCode model explicitly, since the run cannot see the owner's config; never one that reads as an option.
function opencodeModel(): string[] {
  const configHome = process.env['XDG_CONFIG_HOME'] ?? join(homedir(), '.config');
  const model = readJsonFile(join(configHome, 'opencode', 'opencode.json'))?.['model'];
  return typeof model === 'string' && /^[^-]/.test(model) ? ['--model', model] : [];
}

// Makes each {file} a double-quoted $1, tracking the shell's quoting, so the path is never part of the command's text.
// A {file} inside $( ), backticks or $'...' is not protected (a known, owner-accepted limitation).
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

// A file may still be downloading, so it is polled for until it appears or the signal aborts.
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

function captionerEnvironment(searchPath: readonly string[]): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !STRIPPED_VARIABLES.test(name));
  return { ...Object.fromEntries(kept), PATH: searchPath.join(delimiter) };
}
