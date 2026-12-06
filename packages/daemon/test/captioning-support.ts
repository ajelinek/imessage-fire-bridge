// F008 fixtures for attachment captioning: an attachment file on the fixture Mac (a photo, its attachment row's fields,
// FixtureAttachment), fixture captioner scripts (sh, written by the test into a temp folder) that print a caption,
// record each run's argv and environment (and, when asked, its working folder and which paths it could read) to files
// beside them, sleep, exit non-zero, print nothing or start a child
// that outlives them, and the owner's captioning choice saved through the app's own setting. Also every document the
// bridge's database holds, in every collection, read as an administrator (TS009), and a stand-in for the Captioning
// window (its view and IPC as main.ts gives the window's controller them, TS002, TS007), and the recorded linked app with the owner's custom command saved in it
// (withCaptioning), with the placeholder, caption and timeout the caption scenarios share. No fixture runs the real
// claude, codex or opencode.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, vi } from 'vitest';
import { collectionDocuments, collectionIds, type FirestoreDocument } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import type { CaptioningChoice, CaptioningSetting } from '../src/captioning-setting.js';
import { CAPTIONING_CHANNELS, CaptioningWindow, type CaptioningSnapshot, type CaptioningWindowView } from '../src/captioning-window.js';
import type { MessageSyncPaths } from '../src/sync.js';
import { CAPTIONING_ITEM, chooseFromMenu } from './menu-support.js';
import { withRecordedLinkedApp, type RecordedLinkedApp } from './sync-call-record.js';
import type { FixtureAttachment } from './sync-support.js';

/** Messages' placeholder for an attachment in a message's text (U+FFFC). */
export const PLACEHOLDER = '\uFFFC';
/** The caption the fixture captioners print, unless a scenario gives its own. */
export const CAPTION = 'A red bicycle leaning on a brick wall.';
/** The timeout of a captioning scenario on the linked app. */
export const TEST_TIMEOUT_MS = 60_000;

/**
 * How a fixture captioner run behaves: the caption it prints (none unless given), its exit code (0 unless given), how
 * long it sleeps first (none unless given), and whether it first starts a child that sleeps on (its process ID
 * recorded), for the timeout's kill (TS005), holding the run's output unless childLeavesOutput.
 */
export type CaptionerBehavior = { caption?: string; exitCode?: number; sleepS?: number; startsChild?: boolean; childLeavesOutput?: boolean; recordsFolder?: boolean; reads?: string[] };
/** The working folder a run recorded (with recordsFolder): its physical path, its mode (octal) and a copy of its files. */
export type RecordedFolder = { path: string; mode: string; files: Record<string, string> };
/** A fixture captioner: the command the owner enters (Custom, or a preset's CLI name), and its record of each run. */
export type FixtureCaptioner = {
  /** The custom command, naming the attachment's path as {file}; for a preset's CLI, its name. */
  command: string;
  /** The argv each run got (after the script's own path), in order. */
  runs(): string[][];
  /** Whether a run has finished sleeping (written once it prints). */
  finished(): boolean;
  /** The process IDs of each run and, with startsChild, of its child. */
  processIds(): number[];
  /** The environment the last run got, by name. */
  environment(): Map<string, string>;
  /** The last run's working folder, once recorded (recordsFolder): each file's bytes as hex, 'folder' for a folder. */
  workingFolder(): RecordedFolder | undefined;
  /** Each path the run tried to read (reads), as `read <path>` or `denied <path>`. */
  reads(): string[];
};

/**
 * One Captioning window the stand-in opened: the snapshots main sent it, how often it was focused, whether it is
 * closed, and the stand-in for its webContents (the IPC sender); ready() is its page finishing loading, close() the
 * owner closing it.
 */
export type WindowStandIn = { snapshots: CaptioningSnapshot[]; focused: number; closed: boolean; sender: object; ready(): void; close(): void };
/**
 * The Captioning window's controller on stand-ins for Electron's window and ipcMain: each window it opened, in order,
 * and the renderer's save, sent from the newest window unless another sender is given.
 */
export type CaptioningWindowStandIn = { controller: CaptioningWindow; windows: WindowStandIn[]; save(input: unknown, sender?: object): Promise<unknown> };

/** The recorded linked app with the owner's custom command saved in the Captioning window, and the folder its files are in. */
export type CaptioningApp = RecordedLinkedApp & { captioner: FixtureCaptioner; dir: string };

// A tiny JPEG's bytes: what the attachment file holds (its content is never read by the app, only by the captioner).
const PHOTO_BYTES = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');

/**
 * A photo the Mac received (F008): its file, written in this folder under this name, and the attachment row Messages
 * writes for it: a new attachment ID, that path, image/jpeg and the transfer name.
 */
export function photoAttachment(dir: string, name = 'IMG_0001.jpeg'): FixtureAttachment & { filename: string } {
  const filename = join(dir, `${randomUUID()}-${name}`);
  writeFileSync(filename, PHOTO_BYTES);
  return { guid: `at_0_${randomUUID().toUpperCase()}`, filename, mimeType: 'image/jpeg', transferName: name };
}

/**
 * A fixture captioner script in this folder, behaving as given, run as a custom command with the attachment's path as
 * its argument.
 */
export function fixtureCaptioner(dir: string, behavior: CaptionerBehavior = {}): FixtureCaptioner {
  const name = `captioner-${randomUUID()}.sh`;
  return { ...fixtureExecutable(dir, name, behavior), command: `'${join(dir, name)}' {file}` };
}

/**
 * A fixture executable named `name` in this folder (a preset's CLI, TS008), behaving as given: it records its argv (one
 * line per argument, a blank line after each run) and environment, then sleeps, prints the caption and exits with the
 * exit code. It uses only the shell's built-ins and absolute paths, since the app sets its own search path.
 */
export function fixtureExecutable(dir: string, name: string, behavior: CaptionerBehavior = {}): FixtureCaptioner {
  const kinds = ['argv', 'env', 'pids', 'done', 'folder', 'files', 'reads'];
  const files = Object.fromEntries(kinds.map((kind) => [kind, join(dir, `${name}.${kind}`)])) as ScriptFiles;
  writeFileSync(join(dir, name), captionerScript(behavior, files));
  chmodSync(join(dir, name), 0o755);
  const lines = (file: string, separator: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split(separator).filter(Boolean) : []);
  return {
    command: name,
    runs: () => lines(files.argv, '\n\n').map((run) => run.split('\n')),
    finished: () => existsSync(files.done),
    processIds: () => lines(files.pids, '\n').map(Number),
    environment: () => new Map(lines(files.env, '\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])),
    workingFolder: () => recordedFolder(lines(files.folder, '\n'), files.files),
    reads: () => lines(files.reads, '\n'),
  };
}

// The working folder a run recorded: its path and mode lines, once both are written, and the copy of its files.
function recordedFolder([path, mode]: string[], copy: string): RecordedFolder | undefined {
  if (path === undefined || mode === undefined) return undefined;
  const entries = readdirSync(copy, { withFileTypes: true });
  return { path, mode, files: Object.fromEntries(entries.map((entry) => [entry.name, entry.isDirectory() ? 'folder' : readFileSync(join(copy, entry.name)).toString('hex')])) };
}

/** The owner's choice of a custom command, as the Captioning window saves it. */
export function customCommand(command: string): CaptioningChoice {
  return { captioner: 'custom', customCommand: command };
}

/** The owner chose this captioning on the app (its own setting, saved at once), as the Captioning window would. */
export function chooseCaptioning(app: BridgeApp, choice: CaptioningChoice): void {
  const setting = app.captioning;
  if (setting === undefined) throw new Error('the app has no captioning setting');
  expect(setting.choose(choice)).toEqual({ saved: true });
}

/** The Captioning window's controller for this setting (the app's, when given an app), on window and IPC stand-ins. */
export function captioningWindowStandIn(setting: () => CaptioningSetting | undefined): CaptioningWindowStandIn {
  const windows: WindowStandIn[] = [];
  const handlers = new Map<string, (event: { sender: unknown }, input: unknown) => unknown>();
  const createWindow = (): CaptioningWindowView => {
    const readyListeners: (() => void)[] = [];
    const closedListeners: (() => void)[] = [];
    const window: WindowStandIn = {
      snapshots: [],
      focused: 0,
      closed: false,
      sender: {},
      ready: () => readyListeners.forEach((listener) => listener()),
      close: () => {
        window.closed = true;
        closedListeners.forEach((listener) => listener());
      },
    };
    windows.push(window);
    return {
      send: (channel, snapshot) => void (channel === CAPTIONING_CHANNELS.snapshot && window.snapshots.push(snapshot)),
      focus: () => void (window.focused += 1),
      isFrom: (sender) => sender === window.sender,
      onReady: (listener) => void readyListeners.push(listener),
      onClosed: (listener) => void closedListeners.push(listener),
    };
  };
  const controller = new CaptioningWindow({ setting, createWindow, ipc: { handle: (channel, handler) => void handlers.set(channel, handler) } });
  const save = async (input: unknown, sender = windows.at(-1)?.sender): Promise<unknown> => {
    const handler = handlers.get(CAPTIONING_CHANNELS.save);
    if (handler === undefined) throw new Error('the controller handles no save');
    return handler({ sender }, input);
  };
  return { controller, windows, save };
}

/**
 * Runs the steps on the recorded linked app (with the scenario's own sync settings, e.g. a shortened caption wait) once
 * the owner chose "Attachment Captioning…", Custom with a fixture captioner behaving as given, and Save, and the window
 * said "Saved".
 */
export function withCaptioning(behavior: CaptionerBehavior, steps: (app: CaptioningApp) => Promise<void>, messageSync: Partial<MessageSyncPaths> = {}): Promise<void> {
  return withRecordedLinkedApp(async (linked) => {
    const dir = dirname(linked.options.messageSync.userDataDir);
    const captioner = fixtureCaptioner(dir, behavior);
    const stand = captioningWindowStandIn(() => linked.launched.app.captioning);
    await vi.waitFor(() => chooseFromMenu(linked.launched.app, CAPTIONING_ITEM, undefined, stand.controller));
    stand.windows[0]?.ready();
    expect(await stand.save(customCommand(captioner.command))).toEqual({ saved: true, message: 'Saved' });
    await steps({ ...linked, captioner, dir });
  }, messageSync);
}

/** Whether this process is gone (no process with its ID). */
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

/** Every document in every collection of the bridge's database, read as an administrator (TS009). */
export async function everyBridgeDocument(): Promise<FirestoreDocument[]> {
  return (await Promise.all((await collectionIds()).map((id) => collectionDocuments(id)))).flat();
}

/** Where a fixture script records each kind of thing, beside itself. */
type ScriptFiles = Record<'argv' | 'env' | 'pids' | 'done' | 'folder' | 'files' | 'reads', string>;

// The script: records its argv and environment, optionally its working folder (a copy of its files first, then its
// path and mode) and whether it can read each path given, optionally starts a sleeping child (its PID recorded with its
// own), sleeps, marks itself finished, prints the caption and exits.
// The script line starting the sleeping child, holding the run's output unless it leaves it; its PID is recorded here.
function childStart(leavesOutput: boolean | undefined, pids: string): string {
  return `/bin/sleep 60 ${leavesOutput ? '> /dev/null ' : ''}& printf '%s\\n' "$!" >> ${pids}`;
}

function captionerScript({ caption, exitCode = 0, sleepS, startsChild = false, childLeavesOutput, recordsFolder = false, reads = [] }: CaptionerBehavior, files: ScriptFiles): string {
  const quoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  const tryRead = (path: string): string =>
    `if /bin/cat ${quoted(path)} > /dev/null 2>&1; then printf 'read %s\\n' ${quoted(path)}; else printf 'denied %s\\n' ${quoted(path)}; fi >> ${quoted(files.reads)}`;
  return [
    '#!/bin/sh',
    `for argument in "$@"; do printf '%s\\n' "$argument" >> ${quoted(files.argv)}; done`,
    `printf '\\n' >> ${quoted(files.argv)}`,
    `/usr/bin/env > ${quoted(files.env)}`,
    ...(recordsFolder ? [`/bin/cp -R . ${quoted(files.files)}`, `{ /bin/pwd -P; /usr/bin/stat -f %Lp .; } > ${quoted(files.folder)}`] : []),
    ...reads.map(tryRead),
    `printf '%s\\n' "$$" >> ${quoted(files.pids)}`,
    ...(startsChild ? [childStart(childLeavesOutput, quoted(files.pids))] : []),
    ...(sleepS === undefined ? [] : [`/bin/sleep ${sleepS}`]),
    `: > ${quoted(files.done)}`,
    ...(caption === undefined ? [] : [`printf '%s' ${quoted(caption)}`]),
    `exit ${exitCode}`,
    '',
  ].join('\n');
}
