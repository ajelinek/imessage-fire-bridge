// F008 TS008: the captioner presets run their CLI safely. Fake `claude` and `codex` executables (captioning-support's
// fixtureExecutable) stand on the captioner's search path (its test seam), so the real CLIs never run: choosing Claude
// runs `claude` and Codex runs `codex`, each with the attachment's path as its own argv element (no shell, so a path
// holding shell syntax is never run), with the environment stripped of DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_* and
// PATH the search path; the CLI's output, trimmed with its whitespace runs made single spaces, becomes the caption, cut
// to MAX_CAPTION_LENGTH without splitting a surrogate pair. A custom command gets the path as its argument ({file}),
// always within exactly one argument, double-quoted, whether the owner quotes the placeholder ("{file}" or '{file}')
// or writes it inside a larger word, quoted or not (--in={file}), at the top level or inside one level of single or
// double quotes; a {file} inside $( ), backticks or $'...' is not protected (a known limitation, owner-accepted
// 2026-12-03); a run whose captioning stopped before it started is killed at once.
import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { MAX_CAPTION_LENGTH } from '../../function/src/api-contract.js';
import { runCaptioner } from '../src/captioner.js';
import type { CaptioningChoice } from '../src/captioning-setting.js';
import { customCommand, fixtureCaptioner, fixtureExecutable, photoAttachment } from './captioning-support.js';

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
// The prompt each preset passes asks for a description for search.
const PROMPT = expect.stringMatching(/describe/i);

let dir = '';
let previous: Record<string, string | undefined> = {};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'daemon-captioner-'));
  previous = Object.fromEntries(Object.keys({ ...STRIPPED, ...KEPT }).map((name) => [name, process.env[name]]));
  Object.assign(process.env, STRIPPED, KEPT);
});

afterEach(async () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(dir, { recursive: true, force: true });
});

const PRESETS: { preset: string; choice: CaptioningChoice; cli: string; argv(path: string): unknown[] }[] = [
  {
    preset: 'Claude',
    choice: { captioner: 'claude' },
    cli: 'claude',
    argv: (path) => ['-p', '--output-format', 'text', '--allowedTools', 'Read', '--add-dir', dirname(path), expect.stringContaining(path)],
  },
  {
    preset: 'Codex',
    choice: { captioner: 'codex' },
    cli: 'codex',
    argv: (path) => ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '-i', path, PROMPT],
  },
];

test.each(PRESETS)('choosing $preset runs its CLI with the path as its own argument, no shell and a stripped environment @F008-TS008 @happyPath', async ({ choice, cli, argv }) => {
  // Given fake `claude` and `codex` executables on the captioner's search path, each printing a caption.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const executables = { claude: fixtureExecutable(bin, 'claude', { caption: CAPTION_OUTPUT }), codex: fixtureExecutable(bin, 'codex', { caption: CAPTION_OUTPUT }) };
  // And a photo whose file name holds shell syntax.
  const photo = photoAttachment(dir, HOSTILE_NAME);

  // When the preset captions the photo.
  const run = await runCaptioner(photo.filename, choice, AbortSignal.timeout(RUN_DEADLINE_MS), { searchPath: [bin] });

  // Then only the preset's CLI ran, once, with the photo's path as its own argument.
  const ran = executables[cli as keyof typeof executables];
  expect(ran.runs()).toEqual([argv(photo.filename)]);
  expect(Object.values(executables).filter((executable) => executable !== ran && executable.runs().length > 0)).toEqual([]);
  // And no shell ran the path's syntax.
  expect([existsSync(join(dir, 'PWNED')), existsSync(join(bin, 'PWNED')), existsSync(join(tmpdir(), 'PWNED'))]).toEqual([false, false, false]);
  // And its environment held none of DYLD_*, LD_*, NODE_OPTIONS and ELECTRON_*, kept the rest, and searched only the
  // search path.
  const environment = ran.environment();
  expect([...environment.keys()].filter((name) => /^(DYLD_|LD_|ELECTRON_)/.test(name) || name === 'NODE_OPTIONS')).toEqual([]);
  expect([environment.get('F008_KEPT'), environment.get('PATH')]).toEqual(['kept', bin]);
  // And the caption is its output trimmed, with each run of whitespace a single space.
  expect(run).toMatchObject({ caption: CAPTION, outcome: 'captioned', exitCode: 0 });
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
