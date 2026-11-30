// Emulator-suite harness for the Mac app's core: a dedicated test keychain (never the login keychain), the
// app's process runner recorded, its log lines captured, and a test browser opener that only records the
// pages it is asked to open. Bridge-side helpers (owner sign-in, consent page, Firestore writes) come from
// packages/function/test.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { MenuItemConstructorOptions } from 'electron';
import { expect, vi } from 'vitest';
import { approvalRedirect, ownerIdToken, pendingRequest, writeFirestoreDocument } from '../../function/test/support.js';
import { BridgeApp, type AppOptions } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { KEYCHAIN_SERVICE, runProcess, type RunProcess } from '../src/keychain.js';
import type { OutboxChange } from '../src/link.js';
import type { Logger } from '../src/logger.js';
import { menuFor, type MenuIntents, type MenuView } from '../src/menu.js';

/** A keychain file in its own temp directory, made for one test and deleted after it. */
export type TestKeychain = { dir: string; path: string };
/** A process runner that runs the real command and records what it was given. */
export type RecordingRunner = {
  run: RunProcess;
  /** The argv (command first) of every process started, in order. */
  commands: string[][];
  /** The stdin each of those processes was given, in the same order. */
  inputs: string[];
};
/** The launched app's core and everything it did that the test inspects. */
export type LaunchedApp = {
  app: BridgeApp;
  /** Every page the app asked the browser to open, in order; `firstOpen` resolves with the first one. */
  browser: { opened: URL[]; firstOpen: Promise<URL> };
  logs: string[];
  /** The argv (command first) of every process the app started. */
  commands: string[][];
  /** Every exit code the app asked to exit with, in order. */
  exits: number[];
};
/** What a test may set for the launch: the sign-in flow timeout, shortened. */
type LaunchOptions = Pick<AppOptions, 'signInTimeoutMs'>;
/** A send request the test put in the bridge's outbox: its id (the requestId) and the recipient and text it carries. */
export type TestSendRequest = { id: string; to: string; text: string };
/** An outbox change the app delivered, stamped with when it arrived. */
export type SeenChange = OutboxChange & { at: number };

const SECURITY = '/usr/bin/security';
/** The account of the app's Keychain item for the emulator bridge. */
export const APP_KEYCHAIN_ACCOUNT = bridgeTarget('emulator').baseUrl.host;
// Unlocks only the throwaway test keychain; it is not an app secret.
const TEST_KEYCHAIN_PASSWORD = 'daemon-test';
const run = promisify(execFile);
const NO_INTENTS: MenuIntents = { quit: () => {}, signIn: () => {}, reopenSignIn: () => {} };
// An open send request reaches the linked app within this long of being created (F003 overview).
const REALTIME_BUDGET_MS = 2_000;
// Long enough for the Firestore SDK's restarted Listen stream to get its first target response (about 15 ms measured).
const CREDENTIAL_CHANGE_SETTLE_MS = 500;

export async function createTestKeychain(): Promise<TestKeychain> {
  const dir = await mkdtemp(join(tmpdir(), 'daemon-keychain-'));
  const path = join(dir, 'test.keychain-db');
  await run(SECURITY, ['create-keychain', '-p', TEST_KEYCHAIN_PASSWORD, path]);
  return { dir, path };
}

export async function deleteTestKeychain({ dir, path }: TestKeychain): Promise<void> {
  await run(SECURITY, ['delete-keychain', path]);
  await rm(dir, { recursive: true, force: true });
}

/** The app's Keychain item for the emulator bridge, parsed, or undefined when the item does not exist. */
export async function readAppItem(keychain: TestKeychain): Promise<Record<string, unknown> | undefined> {
  try {
    const { stdout } = await run(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', APP_KEYCHAIN_ACCOUNT, '-w', keychain.path]);
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export function recordingRunner(): RecordingRunner {
  const commands: string[][] = [];
  const inputs: string[] = [];
  function run(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
    commands.push([command, ...args]);
    inputs.push(input);
    return runProcess(command, args, input);
  }
  return { run, commands, inputs };
}

/** Builds the emulator app on this test keychain, as a launch would, without starting it; launch again for a restart. */
export function launchApp(keychain: TestKeychain, options: LaunchOptions = {}): LaunchedApp {
  const { run: recordedRun, commands } = recordingRunner();
  const logs: string[] = [];
  const exits: number[] = [];
  const opened: URL[] = [];
  let resolveFirstOpen: (url: URL) => void = () => {};
  const firstOpen = new Promise<URL>((resolve) => (resolveFirstOpen = resolve));
  const logger: Logger = { info: (line) => logs.push(line), error: (line) => logs.push(line) };
  function openBrowser(url: URL): void {
    opened.push(url);
    resolveFirstOpen(url);
  }
  const app = new BridgeApp({
    ...options,
    bridge: bridgeTarget('emulator'),
    keychain: { path: keychain.path, run: recordedRun },
    openBrowser,
    logger,
    exit: (code) => exits.push(code),
  });
  return { app, browser: { opened, firstOpen }, logs, commands, exits };
}

/**
 * Runs the test body on an app launched on a fresh test keychain; stops the app, then deletes the keychain,
 * however the body ends, so no step of the body can leave the throwaway keychain behind.
 */
export async function withLaunchedApp(
  body: (launched: LaunchedApp, keychain: TestKeychain) => Promise<void>,
  options: LaunchOptions = {},
): Promise<void> {
  const keychain = await createTestKeychain();
  const launched = launchApp(keychain, options);
  try {
    await body(launched, keychain);
  } finally {
    await launched.app.stop();
    await deleteTestKeychain(keychain);
  }
}

/** The owner signs in on the launched app's consent page; resolves once the app is linked. */
export async function linkOwner({ app, browser }: LaunchedApp): Promise<void> {
  const idToken = await ownerIdToken();
  const started = app.start();
  const consentPage = await (await fetch(await browser.firstOpen)).text();
  await approveOnConsentPage(consentPage, idToken);
  await started;
}

/** Creates a queued send request in the bridge's outbox, as the bridge's function would, with its own recipient and text. */
export async function createSendRequest(): Promise<TestSendRequest> {
  const id = randomUUID();
  const request = { id, to: `${id.slice(0, 8)}@recipient.test`, text: `live link text ${id}` };
  const now = { timestampValue: new Date().toISOString() };
  await writeFirestoreDocument(`outbox/${id}`, {
    to: { stringValue: request.to },
    text: { stringValue: request.text },
    status: { stringValue: 'queued' },
    createdAt: now,
    updatedAt: now,
  });
  return request;
}

/** Moves a send request in the bridge's outbox to this status, as the bridge would. */
export async function setSendRequestStatus(id: string, status: string): Promise<void> {
  await writeFirestoreDocument(`outbox/${id}`, { status: { stringValue: status }, updatedAt: { timestampValue: new Date().toISOString() } });
}

/** Records every outbox change the app delivers from now on, in arrival order. */
export function recordOutboxChanges(app: BridgeApp): SeenChange[] {
  const seen: SeenChange[] = [];
  app.onOutboxChange((change) => seen.push({ ...change, at: Date.now() }));
  return seen;
}

/** The first recorded change matching all of these fields, once it arrives (within the realtime budget). */
export function waitForChange(seen: SeenChange[], expected: Partial<OutboxChange>): Promise<SeenChange> {
  const entries = Object.entries(expected) as [keyof OutboxChange, string][];
  return vi.waitFor(
    () => {
      const change = seen.find((candidate) => entries.every(([field, value]) => candidate[field] === value));
      if (!change) throw new Error(`no outbox change ${JSON.stringify(expected)} within ${REALTIME_BUDGET_MS} ms`);
      return change;
    },
    { timeout: REALTIME_BUDGET_MS, interval: 20 },
  );
}

/**
 * Creates an open send request and asserts the app receives it (added, queued) within the 2 s realtime budget;
 * returns the request and every outbox change recorded from just before it was created.
 */
export async function expectSendRequestWithinBudget(app: BridgeApp): Promise<{ request: TestSendRequest; changes: SeenChange[] }> {
  const changes = recordOutboxChanges(app);
  const createdAt = Date.now();
  const request = await createSendRequest();
  const added = await waitForChange(changes, { id: request.id, type: 'added', status: 'queued' });
  expect(added.at - createdAt).toBeLessThan(REALTIME_BUDGET_MS);
  return { request, changes };
}

/**
 * Waits for the Firestore SDK's Listen stream to settle after a Firebase credential change (a forced ID-token refresh).
 * The SDK closes and reopens the Listen stream on every credential change. In the Firestore emulator
 * (cloud-firestore-emulator v1.21.0) a write committed while the new stream sends its first target response
 * is written to that stream from a second thread, which garbles the gRPC frame; the client then gets
 * RESOURCE_EXHAUSTED and backs off for over 60 s. The SDK raises no public event when the restart is done,
 * so this is a fixed wait. It is an emulator workaround: the realtime budget is still measured from creation.
 */
export async function settleAfterCredentialChange(): Promise<void> {
  await delay(CREDENTIAL_CHANGE_SETTLE_MS);
}

/** The menu's status and detail lines, and the menu-bar tooltip, for the app's current status. */
export function menuShown(app: BridgeApp): { lines: string[]; tooltip: string } {
  const { items, tooltip } = currentMenu(app, NO_INTENTS);
  return { lines: items.slice(0, 2).map((item) => item.label ?? ''), tooltip };
}

/** Clicks this menu item as the owner would; throws when there is no item or it has no click handler. */
export function clickMenuItem(item: MenuItemConstructorOptions | undefined): void {
  if (!item?.click) throw new Error(`the menu item "${item?.label}" cannot be chosen`);
  // Electron passes the item, window and event; the menu's handlers use none of them.
  (item.click as () => void)();
}

/** Clicks the enabled menu item with this label, as the owner would; resolves once the app has acted on it. */
export async function chooseFromMenu(app: BridgeApp, label: string): Promise<void> {
  const actions: Promise<void>[] = [];
  const { items } = currentMenu(app, {
    quit: () => actions.push(app.quit()),
    signIn: () => actions.push(app.start()),
    reopenSignIn: () => actions.push(app.reopenSignIn()),
  });
  const item = items.find((candidate) => candidate.label === label && candidate.enabled !== false);
  if (!item) throw new Error(`the menu has no enabled "${label}" item`);
  clickMenuItem(item);
  await Promise.all(actions);
}

/** The owner signs in with Google and approves on this consent page; the browser follows the redirect back to the app. */
export async function approveOnConsentPage(html: string, idToken: string): Promise<void> {
  const redirect = await approvalRedirect(pendingRequest(html), idToken);
  const returned = await fetch(redirect);
  if (!returned.ok) throw new Error(`the app's return address answered HTTP ${returned.status}`);
}

/** The files under this directory whose bytes contain any of these values in plain text. */
export async function filesContaining(dir: string, values: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const content = (await readFile(path)).toString('latin1');
    if (values.some((value) => content.includes(value))) found.push(path);
  }
  return found;
}

function currentMenu(app: BridgeApp, intents: MenuIntents): MenuView {
  if (app.status === undefined) throw new Error('the app has published no status yet');
  return menuFor(app.status, intents);
}
