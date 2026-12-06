// F008 TS008: the captioner presets run their CLI safely. Fake `claude`, `codex` and `opencode` executables
// (captioning-support's fixtureExecutable) stand on the captioner's search path (its test seam), so the real CLIs never
// run: each preset runs its CLI, no shell, on a private copy of the attachment (named attachment plus an allowed
// extension, in a fresh 0700 folder in the temp folder that is its working folder and is removed after the run, also
// after a timeout), with its exact locked-down argv, under sandbox-exec denying the home folder's sensitive folders, and
// the environment stripped of DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_*, PATH the search path (OpenCode also gets its
// own config folder and settings, and the owner's model); the attachment's own path and name reach it nowhere. The
// CLI's output, trimmed with its whitespace runs made single spaces, becomes the caption, cut
// to MAX_CAPTION_LENGTH without splitting a surrogate pair. A custom command gets the path as its argument ({file}),
// always within exactly one argument, double-quoted, whether the owner quotes the placeholder ("{file}" or '{file}')
// or writes it inside a larger word, quoted or not (--in={file}), at the top level or inside one level of single or
// double quotes; a {file} inside $( ), backticks or $'...' is not protected (a known limitation, owner-accepted
// 2026-12-03); a run whose captioning stopped before it started is killed at once.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MAX_CAPTION_LENGTH } from '../../function/src/api-contract.js';
import { runCaptioner } from '../src/captioner.js';
import type { Captioner } from '../src/captioning-setting.js';
import { customCommand, fixtureCaptioner, fixtureExecutable, photoAttachment, processGone, type CaptionerBehavior, type FixtureCaptioner } from './captioning-support.js';

// A run that finishes at once is given this long.
const RUN_DEADLINE_MS = 10_000;
// The variables the captioner's environment never holds, set in the app's own environment for the test.
const STRIPPED = { DYLD_INSERT_LIBRARIES: '/tmp/inject.dylib', LD_PRELOAD: '/tmp/inject.so', NODE_OPTIONS: '--require /tmp/inject.js', ELECTRON_RUN_AS_NODE: '1' };
// A variable the captioner's environment keeps.
const KEPT = { F008_KEPT: 'kept' };
// A file name holding shell syntax: a shell given the path would create the file PWNED.
const HOSTILE_NAME = "photo $(touch PWNED) ; 'q' `touch PWNED`.jpeg";
// A file name an unquoted $1 would split into words, expand as a pattern (*) and pass on as an option (--flag).
const SPLITTABLE_NAME = 'photo  * --flag b.jpeg';
const CAPTION_OUTPUT = '  A red   bicycle\n\tleaning on a brick wall.  \n';
const CAPTION = 'A red bicycle leaning on a brick wall.';
// The prompt each preset passes asks for a description for search; Claude's names the private copy.
const PROMPT = expect.stringMatching(/describe/i);
const CLAUDE_PROMPT = expect.stringMatching(/^Describe .+ The file is \.\/attachment\.jpeg\.$/);
// The name a photo's private copy gets.
const COPY = 'attachment.jpeg';
// The settings OpenCode runs with: every tool denied, no MCP servers, plugins, LSP, formatter, sharing or updates.
const OPENCODE_CONFIG = { permission: { '*': 'deny' }, mcp: {}, plugin: [], lsp: false, formatter: false, share: 'disabled', autoupdate: false };
const OPENCODE_SWITCHES = { OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_LSP_DOWNLOAD: '1' };
const CODEX_DISABLED = ['shell_tool', 'code_mode_host', 'hooks', 'plugins', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'multi_agent'];

let dir = '';
// The temp folder the captioner sees (TMPDIR) and the owner's config folder (XDG_CONFIG_HOME), both in the test's folder.
let tmp = '';
let configHome = '';
let previous: Record<string, string | undefined> = {};

beforeEach(async () => {
  // The test's folder by its physical path, so the paths a fixture records (pwd -P) compare as they are.
  dir = realpathSync(await mkdtemp(join(tmpdir(), 'daemon-captioner-')));
  [tmp, configHome] = [join(dir, 'tmp'), join(dir, 'config')];
  [tmp, configHome].forEach((folder) => mkdirSync(folder));
  const variables = { ...STRIPPED, ...KEPT, TMPDIR: tmp, XDG_CONFIG_HOME: configHome };
  previous = Object.fromEntries([...Object.keys(variables), 'HOME'].map((name) => [name, process.env[name]]));
  Object.assign(process.env, variables);
});

afterEach(async () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

type Preset = Exclude<Captioner, 'off' | 'custom'>;
/** A preset: its choice, its CLI's exact argv in its private folder, and what that folder holds beside the copy. */
type PresetCase = { preset: string; captioner: Preset; argv(folder: string): unknown[]; beside: Record<string, string> };

const PRESETS: PresetCase[] = [
  {
    preset: 'Claude',
    captioner: 'claude',
    argv: () => [
      '-p',
      CLAUDE_PROMPT,
      '--safe-mode',
      '--restricted',
      '--strict-mcp-config',
      '--tools',
      'Read',
      '--allowedTools',
      `Read(./${COPY})`,
      '--permission-mode',
      'dontAsk',
      '--permission-prompts',
      'none',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--output-format',
      'text',
    ],
    beside: {},
  },
  { preset: 'Codex', captioner: 'codex', argv: (folder) => codexArgv(folder, COPY), beside: {} },
  { preset: 'OpenCode', captioner: 'opencode', argv: () => opencodeArgv([]), beside: { config: 'folder' } },
];

test.each(PRESETS)(
  'choosing $preset runs its CLI locked down on a private copy of the attachment, removed after the run @F008-TS008 @happyPath',
  async ({ captioner, argv, beside }) => {
    // Given fake `claude`, `codex` and `opencode` executables on the captioner's search path, each printing a caption and
    // recording its working folder.
    const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, recordsFolder: true });
    // And a photo whose file name holds shell syntax.
    const photo = photoAttachment(dir, HOSTILE_NAME);

    // When the preset captions the photo.
    const run = await runCaptioner(photo.filename, { captioner }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

    // Then only the preset's CLI ran, once, with its exact argv, in a fresh folder of the temp folder readable by the
    // owner only, holding just the photo's copy under its fixed name (and, for OpenCode, its empty config folder).
    const ran = executables[captioner];
    const folder = ran.workingFolder();
    expect(folder).toMatchObject({ mode: '700', files: { [COPY]: readFileSync(photo.filename).toString('hex'), ...beside } });
    expect(dirname(folder?.path ?? '')).toBe(tmp);
    expect(ran.runs()).toEqual([argv(folder?.path ?? '')]);
    expect(Object.values(executables).filter((executable) => executable !== ran && executable.runs().length > 0)).toEqual([]);
    // And the folder is gone once the run ended.
    expect(readdirSync(tmp)).toEqual([]);
    // And no shell ran the name's syntax, and the photo's own path and name reached the CLI in no argument or variable.
    expect([existsSync(join(dir, 'PWNED')), existsSync(join(bin, 'PWNED')), existsSync(join(tmp, 'PWNED'))]).toEqual([false, false, false]);
    const given = JSON.stringify([ran.runs(), [...ran.environment().values()]]);
    expect([basename(photo.filename), HOSTILE_NAME].filter((name) => given.includes(name))).toEqual([]);
    // And its environment held none of DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_*, kept the rest, and searched only the
    // search path.
    const environment = ran.environment();
    expect([...environment.keys()].filter((name) => /^(DYLD_|LD_|ELECTRON_)/.test(name) || name === 'NODE_OPTIONS')).toEqual([]);
    expect([environment.get('F008_KEPT'), environment.get('PATH')]).toEqual(['kept', bin]);
    // And the caption is its output trimmed, with each run of whitespace a single space.
    expect(run).toMatchObject({ caption: CAPTION, outcome: 'captioned', exitCode: 0 });
  },
);

test('OpenCode runs with its own empty config folder and locked-down settings, not the owner\'s @F008-TS008 @happyPath', async () => {
  // Given a fake `opencode` recording its environment and working folder.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, recordsFolder: true });

  // When OpenCode captions a photo.
  await runCaptioner(photoAttachment(dir).filename, { captioner: 'opencode' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then its config folder is the empty folder beside the copy, and it got every tool denied and its extras switched off.
  const environment = executables.opencode.environment();
  const folder = executables.opencode.workingFolder()?.path ?? '';
  expect(environment.get('XDG_CONFIG_HOME')).toBe(join(folder, 'config'));
  expect(JSON.parse(environment.get('OPENCODE_CONFIG_CONTENT') ?? 'null')).toEqual(OPENCODE_CONFIG);
  expect(Object.fromEntries(Object.keys(OPENCODE_SWITCHES).map((name) => [name, environment.get(name)]))).toEqual(OPENCODE_SWITCHES);
});

// The owner's opencode.json, and the model arguments OpenCode then gets.
const OPENCODE_MODELS: { owner: string; config: string | undefined; args: string[] }[] = [
  { owner: 'chose a model', config: JSON.stringify({ model: 'anthropic/claude-sonnet-4-5', mcp: { gmail: {} } }), args: ['--model', 'anthropic/claude-sonnet-4-5'] },
  { owner: 'chose an option-like model', config: JSON.stringify({ model: '--yolo' }), args: [] },
  { owner: 'wrote no JSON', config: 'model: nope', args: [] },
  { owner: 'has no config', config: undefined, args: [] },
];

test.each(OPENCODE_MODELS)('OpenCode carries only the owner\'s model when the owner $owner @F008-TS008 @edgePath', async ({ config, args }) => {
  // Given the owner's opencode.json in their config folder (or none).
  if (config !== undefined) {
    mkdirSync(join(configHome, 'opencode'));
    writeFileSync(join(configHome, 'opencode', 'opencode.json'), config);
  }
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT });

  // When OpenCode captions a photo.
  await runCaptioner(photoAttachment(dir).filename, { captioner: 'opencode' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then it got the owner's model as --model only when that is a usable one, and nothing else from the owner's config.
  expect(executables.opencode.runs()).toEqual([opencodeArgv(args)]);
});

// An attachment's file name, and the name its private copy gets.
const COPY_NAMES = [
  { name: 'IMG_0002.HEIC', copy: 'attachment.heic' },
  { name: 'scan.pdf', copy: 'attachment.pdf' },
  { name: 'notes.sh', copy: 'attachment' },
  { name: 'photo', copy: 'attachment' },
];

test.each(COPY_NAMES)('an attachment named $name is copied as $copy @F008-TS008 @edgePath', async ({ name, copy }) => {
  // Given a fake `codex`, and an attachment with this name.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, recordsFolder: true });
  const photo = photoAttachment(dir, name);

  // When Codex captions it.
  await runCaptioner(photo.filename, { captioner: 'codex' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then its copy has the lower-cased extension when allowed, and no extension otherwise.
  const folder = executables.codex.workingFolder();
  expect(Object.keys(folder?.files ?? {})).toEqual([copy]);
  expect(executables.codex.runs()).toEqual([codexArgv(folder?.path ?? '', copy)]);
});

test.each(PRESETS)('$preset runs under a sandbox that denies the home folder\'s private folders @F008-TS008 @errorPath', async ({ captioner }) => {
  // Given a home folder holding a Messages file and an SSH key.
  const secrets = homeSecrets();
  // And a fake preset CLI that tries to read them and its own copy.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, reads: [`./${COPY}`, ...secrets] });

  // When the preset captions a photo.
  await runCaptioner(photoAttachment(dir).filename, { captioner }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then it could read its copy, and neither secret.
  expect(executables[captioner].reads()).toEqual([`read ./${COPY}`, ...secrets.map((secret) => `denied ${secret}`)]);
});

test('a custom command runs without the presets\' sandbox @F008-TS008 @edgePath', async () => {
  // Given a home folder holding a Messages file and an SSH key, and a custom command that tries to read them.
  const secrets = homeSecrets();
  const captioner = fixtureCaptioner(dir, { caption: CAPTION_OUTPUT, reads: secrets });

  // When the custom command captions a photo.
  await runCaptioner(photoAttachment(dir).filename, customCommand(captioner.command), AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [dir] });

  // Then it read both, as the owner's own command may.
  expect(captioner.reads()).toEqual(secrets.map((secret) => `read ${secret}`));
});

test('a preset that runs past the deadline is killed and its private folder removed @F008-TS008 @errorPath', async () => {
  // Given a fake `claude` that records its working folder, then sleeps long past the test's own time.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, recordsFolder: true, sleepS: 30 });
  const stop = new AbortController();

  // When Claude captions a photo, and the deadline passes once it is running.
  const running = runCaptioner(photoAttachment(dir).filename, { captioner: 'claude' }, stop.signal, { searchPath: [bin] });
  await vi.waitFor(() => expect(executables.claude.workingFolder()).toBeDefined(), { timeout: RUN_DEADLINE_MS });
  stop.abort();
  const run = await running;

  // Then the run timed out with no caption, its CLI killed, and its private folder in the temp folder is gone.
  expect(run).toMatchObject({ caption: undefined, outcome: 'timedOut' });
  expect(executables.claude.finished()).toBe(false);
  expect(dirname(executables.claude.workingFolder()?.path ?? '')).toBe(tmp);
  expect(readdirSync(tmp)).toEqual([]);
});

test('a preset that leaves a background child when it exits has the child killed before its private folder goes @F008-TS008 @errorPath', async () => {
  // Given a fake `opencode` that starts a child sleeping long past the test's own time, away from its output, then exits.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT, startsChild: true, childLeavesOutput: true });

  // When OpenCode captions a photo.
  const run = await runCaptioner(photoAttachment(dir).filename, { captioner: 'opencode' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then the caption is kept, the child is dead once the run is over, and no private folder is left.
  expect(run).toMatchObject({ caption: CAPTION, outcome: 'captioned' });
  const [, child] = executables.opencode.processIds();
  await vi.waitFor(() => expect(processGone(child ?? 0)).toBe(true), { timeout: 2_000 });
  expect(readdirSync(tmp)).toEqual([]);
});

test('an attachment that cannot be copied captions nothing and runs no CLI @F008-TS008 @errorPath', async () => {
  // Given a fake `codex`, and a photo its owner cannot read.
  const { bin, executables } = fakePresets({ caption: CAPTION_OUTPUT });
  const photo = photoAttachment(dir);
  chmodSync(photo.filename, 0o000);

  // When Codex captions it.
  const run = await runCaptioner(photo.filename, { captioner: 'codex' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then the run failed, the CLI never ran, and no private folder is left.
  expect(run).toMatchObject({ caption: undefined, outcome: 'failed' });
  expect(executables.codex.runs()).toEqual([]);
  expect(readdirSync(tmp)).toEqual([]);
});

test('a caption longer than the limit is cut to MAX_CAPTION_LENGTH without splitting a surrogate pair @F008-TS008 @edgePath', async () => {
  // Given a fake `claude` that prints a caption whose limit falls inside an emoji.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const long = `${'a'.repeat(MAX_CAPTION_LENGTH - 1)}😀${'b'.repeat(100)}`;
  fixtureExecutable(bin, 'claude', { caption: long });

  // When Claude captions a photo.
  const run = await runCaptioner(photoAttachment(dir).filename, { captioner: 'claude' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then the caption is the output's first MAX_CAPTION_LENGTH - 1 code units: the emoji is not split.
  expect(run.caption).toBe('a'.repeat(MAX_CAPTION_LENGTH - 1));
});

test('a preset whose CLI is not on the search path captions nothing @F008-TS008 @errorPath', async () => {
  // Given no `codex` on the captioner's search path.
  const bin = join(dir, 'bin');
  mkdirSync(bin);

  // When Codex captions a photo.
  const run = await runCaptioner(photoAttachment(dir).filename, { captioner: 'codex' }, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then there is no caption, and the run says the CLI was not found.
  expect(run).toMatchObject({ caption: undefined, outcome: 'notFound' });
});

test('a custom command gets the path only as its argument, never in its text @F008-TS008 @happyPath', async () => {
  // Given a custom command naming the path as {file}, and a photo whose file name holds shell syntax.
  const captioner = fixtureCaptioner(dir, { caption: CAPTION_OUTPUT });
  const photo = photoAttachment(dir, HOSTILE_NAME);

  // When the custom command captions the photo.
  const run = await runCaptioner(photo.filename, customCommand(captioner.command), AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [dir] });

  // Then the command got the path as its one argument, no shell ran the path's syntax, and the output is the caption.
  expect(captioner.runs()).toEqual([[photo.filename]]);
  expect([existsSync(join(dir, 'PWNED')), existsSync(join(tmpdir(), 'PWNED'))]).toEqual([false, false]);
  expect(run).toMatchObject({ caption: CAPTION, outcome: 'captioned' });
});

// The ways an owner may write the path into a custom command, and the argument the command then gets for a path.
const PLACEHOLDERS: { placeholder: string; argument(path: string): string }[] = [
  { placeholder: '"{file}"', argument: (path) => path },
  { placeholder: "'{file}'", argument: (path) => path },
  { placeholder: '"--in={file}"', argument: (path) => `--in=${path}` },
  { placeholder: "'--in={file}'", argument: (path) => `--in=${path}` },
  { placeholder: '--in={file}', argument: (path) => `--in=${path}` },
];

test.each(PLACEHOLDERS)('a custom command that writes the path as $placeholder still gets it within one argument @F008-TS008 @errorPath', async ({ placeholder, argument }) => {
  // Given a custom command naming the path as {file} quoted or inside a larger word, and a photo whose file name the
  // shell would split into words, expand as a pattern and read as an option.
  const captioner = fixtureCaptioner(dir, { caption: CAPTION_OUTPUT });
  const photo = photoAttachment(dir, SPLITTABLE_NAME);

  // When the custom command captions the photo.
  const command = captioner.command.replace('{file}', placeholder);
  const run = await runCaptioner(photo.filename, customCommand(command), AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [dir] });

  // Then the command got exactly one argument holding the path unchanged, and the output is the caption.
  expect(captioner.runs()).toEqual([[argument(photo.filename)]]);
  expect(run).toMatchObject({ caption: CAPTION, outcome: 'captioned' });
});

test('a run whose captioning stopped before it started is killed at once @F008-TS005 @errorPath', async () => {
  // Given a custom command that would sleep long past the test's own time, and captioning already stopped.
  const captioner = fixtureCaptioner(dir, { caption: CAPTION_OUTPUT, sleepS: 30 });
  const stopped = AbortSignal.abort();

  // When the command captions a photo already there.
  const run = await runCaptioner(photoAttachment(dir).filename, customCommand(captioner.command), stopped, { searchPath: [dir] });

  // Then the run ends at once with no caption, its command killed before it finished.
  expect(run).toMatchObject({ caption: undefined, outcome: 'timedOut' });
  expect(run.durationMs).toBeLessThan(RUN_DEADLINE_MS);
  expect(captioner.finished()).toBe(false);
});

// Fake `claude`, `codex` and `opencode` executables behaving as given, in a bin folder of the test's folder.
function fakePresets(behavior: CaptionerBehavior): { bin: string; executables: Record<Preset, FixtureCaptioner> } {
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const presets: Preset[] = ['claude', 'codex', 'opencode'];
  return { bin, executables: Object.fromEntries(presets.map((name) => [name, fixtureExecutable(bin, name, behavior)])) as Record<Preset, FixtureCaptioner> };
}

// Codex's exact argv in this private folder, for a copy with this name.
function codexArgv(folder: string, copy: string): unknown[] {
  const disabled = CODEX_DISABLED.flatMap((feature) => ['--disable', feature]);
  return ['exec', '--skip-git-repo-check', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only', ...disabled, '-c', 'web_search="disabled"', '--color', 'never', '-C', folder, '-i', copy, '--', PROMPT];
}

// OpenCode's exact argv for a photo's copy, with these model arguments.
function opencodeArgv(model: string[]): unknown[] {
  return ['run', '--standalone', '--archived', ...model, '--file', COPY, '--', PROMPT];
}

// A home folder for the run (HOME, restored after the test) holding a Messages file and an SSH key; their paths.
function homeSecrets(): string[] {
  const home = join(dir, 'home');
  process.env['HOME'] = home;
  const secrets = [join(home, 'Library', 'Messages', 'chat.db'), join(home, '.ssh', 'id_ed25519')];
  for (const secret of secrets) {
    mkdirSync(dirname(secret), { recursive: true });
    writeFileSync(secret, 'secret');
  }
  return secrets;
}
