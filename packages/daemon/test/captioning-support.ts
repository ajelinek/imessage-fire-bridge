// F008 fixtures for attachment captioning: an attachment file on the fixture Mac (a photo, its attachment row's fields,
// FixtureAttachment), fixture captioner scripts (sh, written by the test into a temp folder) that print a caption,
// record each run's argv and environment to files beside them, sleep, exit non-zero, print nothing or start a child
// that outlives them, and the owner's captioning choice saved through the app's own setting (or, before a launch,
// through a setting on the app's data folder). Also every document the bridge's database holds, in every collection,
// read as an administrator (TS009), and a stand-in for the Captioning window (its view and IPC as main.ts gives the
// window's controller them, TS002, TS007), and the recorded linked app with the owner's custom command saved in it
// (withCaptioning), with the placeholder, caption and timeout the caption scenarios share. No fixture runs the real
// claude or codex.
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, vi } from 'vitest';
import { collectionDocuments, collectionIds, type FirestoreDocument } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { CaptioningSetting, type CaptioningChoice } from '../src/captioning-setting.js';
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
 * recorded), for the timeout's kill (TS005).
 */
export type CaptionerBehavior = { caption?: string; exitCode?: number; sleepS?: number; startsChild?: boolean };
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
  const [argvFile, envFile, pidFile, doneFile] = ['argv', 'env', 'pids', 'done'].map((kind) => join(dir, `${name}.${kind}`)) as [string, string, string, string];
  writeFileSync(join(dir, name), captionerScript(behavior, { argvFile, envFile, pidFile, doneFile }));
  chmodSync(join(dir, name), 0o755);
  const lines = (file: string, separator: string): string[] => (existsSync(file) ? readFileSync(file, 'utf8').split(separator).filter(Boolean) : []);
  return {
    command: name,
    runs: () => lines(argvFile, '\n\n').map((run) => run.split('\n')),
    finished: () => existsSync(doneFile),
    processIds: () => lines(pidFile, '\n').map(Number),
    environment: () => new Map(lines(envFile, '\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])),
  };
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

/** The owner chose this captioning before the app starts: saved in the app's data folder, which it reads at launch. */
export function chooseCaptioningBeforeLaunch(userDataDir: string, choice: CaptioningChoice): void {
  expect(new CaptioningSetting({ userDataDir }).choose(choice)).toEqual({ saved: true });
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

// The script: records its argv and environment, optionally starts a sleeping child (its PID recorded with its own),
// sleeps, marks itself finished, prints the caption and exits.
function captionerScript({ caption, exitCode = 0, sleepS, startsChild = false }: CaptionerBehavior, files: { argvFile: string; envFile: string; pidFile: string; doneFile: string }): string {
  const quoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return [
    '#!/bin/sh',
    `for argument in "$@"; do printf '%s\\n' "$argument" >> ${quoted(files.argvFile)}; done`,
    `printf '\\n' >> ${quoted(files.argvFile)}`,
    `/usr/bin/env > ${quoted(files.envFile)}`,
    `printf '%s\\n' "$$" >> ${quoted(files.pidFile)}`,
    ...(startsChild ? [`/bin/sleep 60 & printf '%s\\n' "$!" >> ${quoted(files.pidFile)}`] : []),
    ...(sleepS === undefined ? [] : [`/bin/sleep ${sleepS}`]),
    `: > ${quoted(files.doneFile)}`,
    ...(caption === undefined ? [] : [`printf '%s' ${quoted(caption)}`]),
    `exit ${exitCode}`,
    '',
  ].join('\n');
}
