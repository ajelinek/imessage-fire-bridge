// Emulator-suite harness for the Mac app's core: a dedicated test keychain (never the login keychain), the
// app's process runner recorded, its log lines captured, a test browser opener that only records the
// pages it is asked to open, and a stand-in for the native confirmation alert. Bridge-side helpers (owner sign-in,
// consent page, Firestore writes) come from packages/function/test.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, vi } from 'vitest';
import {
  approvalRedirect,
  authorizeWith,
  deleteOutboxDocument,
  emulatorFixture,
  exchangeForTokens,
  ownerIdToken,
  pendingRequest,
  PUBLIC_BASE_URL,
  writeClientRecord,
  writeFirestoreDocument,
} from '../../function/test/support.js';
import { compareApiVersions, INCOMPATIBLE_API_VERSION_ERROR, INCOMPATIBLE_API_VERSION_STATUS } from '../../function/src/api-contract.js';
import { BridgeApp, type AppOptions } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { Keychain, KEYCHAIN_SERVICE, runProcess, type ProcessResult, type RunProcess } from '../src/keychain.js';
import type { OutboxChange } from '../src/link.js';
import type { Logger } from '../src/logger.js';
import type { ConfirmAlert } from '../src/menu.js';
import { chooseFromMenu, menuShown } from './menu-support.js';

export * from './menu-support.js';
export * from './revoke-support.js';
export * from './contacts-fixture.js';
export * from './sync-support.js';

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
/**
 * What a test may set for the launch: the sign-in flow timeout, the outage retry delay and the connected-apps list's
 * least gap between fetches, shortened, the bridge's fetch, the check for whether the Mac has a network, the app's API
 * version, the confirmation alert (an alertStandIn's; when omitted, any alert fails the step that shows it), the
 * runner the app's `security` calls go through (recorded either way; the real one when omitted), and the fixture Mac
 * the app syncs messages from (sync-support's withMacFixture; no sync when omitted).
 */
type LaunchOptions = Partial<
  Pick<AppOptions, 'signInTimeoutMs' | 'retryDelayMs' | 'connectedAppsGapMs' | 'fetch' | 'isOnline' | 'apiVersion' | 'confirm' | 'messageSync'>
> & {
  run?: RunProcess;
};
/**
 * The test stand-in for the native confirmation alert: it records each alert the app shows (message, detail, buttons,
 * default and cancel button) and answers it with the button the step names. One alert is open at a time.
 */
export type AlertStandIn = {
  confirm: AppOptions['confirm'];
  /** Every alert the app has shown, in order. */
  shown: ConfirmAlert[];
  /** The owner chooses this button on the open alert; throws when no open alert has it. */
  choose(button: string): void;
};
/** The bridge's answers to one path, held: each call reaches the bridge, and only its answer waits for release(). */
export type HeldAnswers = {
  /** Resolves once the bridge has answered a call to the path (that answer still held). */
  answered: Promise<void>;
  /** The held answers reach the app, and later calls to the path are answered at once. */
  release(): void;
};
/**
 * A runner on which the owner cancels macOS's prompt to unlock the keychain: until unlock() (and again from lock()),
 * every read of a Keychain item gets `security`'s answer for a cancelled unlock prompt, without starting a process, so
 * the item itself is never touched; every other command runs for real.
 */
export type CancelledUnlockReplay = {
  run: RunProcess;
  /** How many times the app has asked the Keychain (read its item) through this runner, before and after unlock(). */
  reads(): number;
  /** The owner unlocks the keychain at macOS's prompt: the replay ends, so each read from now on runs for real. */
  unlock(): void;
  /** The login keychain locks again and the owner cancels macOS's prompt: the replay resumes for each read from now on. */
  lock(): void;
};
/**
 * The test stand-in in front of the bridge's public address: the app's bridge calls go through its fetch, and the
 * app asks its isOnline whether the Mac has a network.
 */
export type SwitchableBridge = {
  fetch: FetchLike;
  /** The path of every bridge call made through `fetch`, in order, whether it was answered or refused. */
  calledPaths: string[];
  /** Whether the Mac has a network: false from dropNetwork until restoreNetwork. */
  isOnline: () => boolean;
  /**
   * From now on every bridge call (or, given a path, only the calls to that path) is refused at the connection,
   * with no HTTP answer, as when the bridge is down.
   */
  stopAnswering(path?: string): void;
  /**
   * From now on every bridge call (or, given a path, only the calls to that path) is answered with this HTTP status
   * and a body that is not an OAuth error, without reaching the bridge, as a failing bridge answers.
   */
  failWith(status: number, path?: string): void;
  /**
   * From now on the calls to this path are answered as a bridge on this API version answers a call on another
   * (incompatible API version, naming its own), without reaching the bridge.
   */
  answerAsApiVersion(bridgeVersion: number, path: string): void;
  /**
   * The next call to this path is answered as the bridge answers an expired access token (401 invalid_token, with its
   * WWW-Authenticate challenge), without reaching the bridge; from then on every bridge call reaches the bridge again.
   */
  answerOnceAsExpiredSession(path: string): void;
  /** From now on the bridge's answers to calls to this path are held until released (HeldAnswers). */
  holdAnswers(path: string): HeldAnswers;
  /** From now on every bridge call reaches the bridge again. */
  answerAgain(): void;
  /** From now on the Mac has no network: every bridge call is refused at the connection, and isOnline() is false. */
  dropNetwork(): void;
  /** The network returns: isOnline() is true, and every bridge call reaches the bridge again. */
  restoreNetwork(): void;
};
/** How the bridge stand-in answers a bridge call it keeps from the bridge. */
type KeptCallAnswer = (target: URL, init?: RequestInit) => Promise<Response>;
/** A send request the test put in the bridge's outbox: its id (the requestId) and the recipient and text it carries. */
export type TestSendRequest = { id: string; to: string; text: string };
/** When an app connected and was last used, as epoch milliseconds. */
export type Times = { connectedAt: number; lastUsedAt: number };
/** The bridge token pair the app's Keychain item holds. */
export type TokenPair = { access_token: string; refresh_token: string };
/** An outbox change the app delivered, stamped with when it arrived. */
export type SeenChange = OutboxChange & { at: number };

const SECURITY = '/usr/bin/security';
/** The account of the app's Keychain item for the emulator bridge. */
export const APP_KEYCHAIN_ACCOUNT = bridgeTarget('emulator').baseUrl.host;
// The `security` options that name the app's Keychain item for the emulator bridge.
const APP_ITEM = ['-s', KEYCHAIN_SERVICE, '-a', APP_KEYCHAIN_ACCOUNT];
// Unlocks only the throwaway test keychain; it is not an app secret.
const TEST_KEYCHAIN_PASSWORD = 'daemon-test';
const run = promisify(execFile);
/** An open send request reaches the linked app within this long of being created (F003 overview). */
const REALTIME_BUDGET_MS = 2_000;
/** Served by the Hosting emulator from hosting/emulator-test/claude-client.json, with the client name "Claude" (F004 specs). */
export const CLAUDE_ID = emulatorFixture('claude-client.json');
/** The first fetch of the connected-apps list lands within this long of the link opening. */
export const LIST_WAIT_MS = 5_000;
/** After the bridge answers a revoke, the menu drops the row, the list is fetched again and the bridge logs the revoke within this long. */
export const AFTER_REVOKE_WAIT_MS = 2_000;
/** Time units, as epoch-millisecond arithmetic: see Times and setTimes. */
export const MINUTE_MS = 60 * 1_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
/** The least gap between the starts of two list fetches (connectedAppsGapMs): under the emulator's 2.5 s refresh period, so each bridge-session refresh refetches the list. */
export const SHORT_FETCH_GAP_MS = 1_000;
// firebase-tools writes everything the emulators log, the function's console lines included, to firebase-debug.log in
// the directory `firebase emulators:exec` runs in (the repo root, where `pnpm test` runs it), and deletes it once the
// run succeeds.
const BRIDGE_LOG = fileURLToPath(new URL('../../../firebase-debug.log', import.meta.url));
/** The emulator bridge's access-token lifetime: emulator-env.mjs forces ACCESS_TOKEN_TTL_SECONDS to 5 on every run. */
export const EMULATOR_TOKEN_LIFETIME_S = 5;
/** A sign-in a test expects never to begin times out this soon, so one that does fails the test quickly. */
export const UNEXPECTED_SIGN_IN_TIMEOUT_MS = 1_000;
/**
 * A sign-in the owner never finishes times out this soon, yet one the owner does finish (linkOwner, TS011's relink)
 * completes within it, as does registering and opening the consent page.
 */
export const UNFINISHED_SIGN_IN_TIMEOUT_MS = 3_000;
/** The outage retry delay, shortened from production's so the app retries within the test. */
export const OUTAGE_RETRY_MS = 500;
/** One emulator access-token lifetime and the refresh after it: how long a menu line may take to change by default. */
export const REFRESH_WAIT_MS = 2 * EMULATOR_TOKEN_LIFETIME_S * 1_000;
/** The bridge's OAuth token endpoint (its authorization-server metadata's token_endpoint), where a refresh ends. */
export const TOKEN_ENDPOINT_PATH = '/token';
/** What a failing bridge answers instead of an OAuth error: a server error. */
export const SERVER_ERROR_STATUS = 503;
/** The name the app registers with the bridge, which its consent page and its row in the Connected Apps list show. */
export const APP_NAME = 'iMessage Fire Bridge for Mac';
/** This Mac's row in the Connected Apps section (F004 specs). */
export const THIS_MAC_ROW = `${APP_NAME} — this Mac`;

/** The bridge's connected-apps list path (GET; the revoke is POSTed under it). */
export const CONNECTED_APPS_PATH = '/connected-apps';
/** The bridge's revoke path (POST). */
export const REVOKE_PATH = `${CONNECTED_APPS_PATH}/revoke`;
// Long enough for the Firestore SDK's restarted Listen stream to get its first target response (about 15 ms measured).
const CREDENTIAL_CHANGE_SETTLE_MS = 500;
// What `security` reports when the owner cancels macOS's unlock prompt: errSecUserCanceled (-128) exits with its low
// byte, 128 (as errSecItemNotFound, -25300, exits 44), and prints the error's message. The message is that OSStatus's
// text; the call-name prefix before it is illustrative, not captured from a real run.
const CANCELLED_UNLOCK_PROMPT: ProcessResult = {
  status: 128,
  stdout: '',
  stderr: 'security: SecKeychainSearchCopyNext: User canceled the operation.',
};
// The `security` commands that read and delete a Keychain item (the app's command line starts with them).
const READ_COMMAND = 'find-generic-password';
export const DELETE_COMMAND = 'delete-generic-password';
// The body a failing bridge (or a proxy in front of it) answers with: plain text, not an OAuth error.
const FAILING_BRIDGE_BODY = 'Service Unavailable';
// How the bridge's bearer check answers an app call whose access token has expired.
const EXPIRED_SESSION_STATUS = 401;
const EXPIRED_SESSION_BODY = { error: 'invalid_token', error_description: 'Token has expired' };
const EXPIRED_SESSION_CHALLENGE = 'Bearer error="invalid_token", error_description="Token has expired"';

async function createTestKeychain(): Promise<TestKeychain> {
  const dir = await mkdtemp(join(tmpdir(), 'daemon-keychain-'));
  const path = join(dir, 'test.keychain-db');
  await run(SECURITY, ['create-keychain', '-p', TEST_KEYCHAIN_PASSWORD, path]);
  return { dir, path };
}

async function deleteTestKeychain({ dir, path }: TestKeychain): Promise<void> {
  await run(SECURITY, ['delete-keychain', path]);
  await rm(dir, { recursive: true, force: true });
}

/** The app's Keychain item for the emulator bridge, parsed, or undefined when the item does not exist. */
export async function readAppItem(keychain: TestKeychain): Promise<Record<string, unknown> | undefined> {
  try {
    const { stdout } = await run(SECURITY, [READ_COMMAND, ...APP_ITEM, '-w', keychain.path]);
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The bridge token pair in the app's Keychain item; throws when the item holds none. */
export async function storedTokens(keychain: TestKeychain): Promise<TokenPair> {
  const item = await readAppItem(keychain);
  const tokens = item?.['tokens'] as Partial<TokenPair> | undefined;
  if (!tokens?.access_token || !tokens.refresh_token) throw new Error('the Keychain item holds no bridge tokens');
  return { access_token: tokens.access_token, refresh_token: tokens.refresh_token };
}

/** A token pair the Keychain item came to hold, and when the test saw it there. */
export type SeenPair = { tokens: TokenPair; at: number };

/** The token pair the Keychain item holds once it no longer holds `previous`, and when that was seen. */
export function waitForNewTokens(keychain: TestKeychain, previous: TokenPair): Promise<SeenPair> {
  return vi.waitFor(
    async () => {
      const tokens = await storedTokens(keychain);
      if (tokens.access_token === previous.access_token) throw new Error(`the Keychain still holds the same access token after ${REFRESH_WAIT_MS} ms`);
      return { tokens, at: Date.now() };
    },
    { timeout: REFRESH_WAIT_MS, interval: 100 },
  );
}

/** The client id of the registration the app keeps in its Keychain item. */
export async function registeredClientId(keychain: TestKeychain): Promise<string> {
  const registration = (await readAppItem(keychain))?.['clientInformation'] as { client_id?: string } | undefined;
  if (!registration?.client_id) throw new Error('the Keychain item holds no registration');
  return registration.client_id;
}

/** Deletes the app's Keychain item for the emulator bridge from this test keychain only; rejects when there is none. */
export async function deleteAppItem(keychain: TestKeychain): Promise<void> {
  await run(SECURITY, [DELETE_COMMAND, ...APP_ITEM, keychain.path]);
}

/** The app's Keychain item on this test keychain, read and written as the app does (its raw value), through the real `security` or this runner. */
export function appItem(keychain: TestKeychain, run?: RunProcess): Keychain {
  return new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path, run });
}

/** Records each process `underlying` is asked to start (the real runner when omitted), then starts it there. */
export function recordingRunner(underlying: RunProcess = runProcess): RecordingRunner {
  const commands: string[][] = [];
  const inputs: string[] = [];
  function run(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
    commands.push([command, ...args]);
    inputs.push(input);
    return underlying(command, args, input);
  }
  return { run, commands, inputs };
}

/** From now on, on this runner, the owner cancels every macOS prompt to unlock the keychain until unlock(), and again from lock() (CancelledUnlockReplay). */
export function cancelledUnlockReplay(): CancelledUnlockReplay {
  let reads = 0;
  let unlocked = false;
  function run(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
    const isRead = input.startsWith(READ_COMMAND);
    if (isRead) reads += 1;
    if (isRead && !unlocked) return Promise.resolve(CANCELLED_UNLOCK_PROMPT);
    return runProcess(command, args, input);
  }
  return {
    run,
    reads: () => reads,
    unlock: () => {
      unlocked = true;
    },
    lock: () => {
      unlocked = false;
    },
  };
}

/** Builds the emulator app on this test keychain, as a launch would, without starting it; launch again for a restart. */
function launchApp(keychain: TestKeychain, { run: underlyingRun, ...options }: LaunchOptions = {}): LaunchedApp {
  const { run: recordedRun, commands } = recordingRunner(underlyingRun);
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
    confirm: unexpectedAlert,
    ...options,
    bridge: bridgeTarget('emulator'),
    keychain: { path: keychain.path, run: recordedRun },
    openBrowser,
    logger,
    exit: (code) => exits.push(code),
  });
  return { app, browser: { opened, firstOpen }, logs, commands, exits };
}

/** Runs the test body on a fresh test keychain and deletes the keychain however the body ends. */
export async function withTestKeychain(body: (keychain: TestKeychain) => Promise<void>): Promise<void> {
  const keychain = await createTestKeychain();
  try {
    await body(keychain);
  } finally {
    await deleteTestKeychain(keychain);
  }
}

/**
 * Runs the test body on an app launched on a fresh test keychain; stops the app, then deletes the keychain,
 * however the body ends, so no step of the body can leave the throwaway keychain behind.
 */
export function withLaunchedApp(
  body: (launched: LaunchedApp, keychain: TestKeychain) => Promise<void>,
  options: LaunchOptions = {},
): Promise<void> {
  return withTestKeychain(async (keychain) => {
    const launched = launchApp(keychain, options);
    try {
      await body(launched, keychain);
    } finally {
      await launched.app.stop();
    }
  });
}

/**
 * Runs the test body on the app started again on this keychain, after a first launch signed in and stopped; stops
 * the restarted app however the body ends. A sign-in the restart should not begin times out at once, unless the
 * test sets its own timeout.
 */
export async function withRestartedApp(
  keychain: TestKeychain,
  body: (restarted: LaunchedApp) => Promise<void>,
  options: LaunchOptions = {},
): Promise<void> {
  const restarted = launchApp(keychain, { signInTimeoutMs: UNEXPECTED_SIGN_IN_TIMEOUT_MS, ...options });
  try {
    await body(restarted);
  } finally {
    await restarted.app.stop();
  }
}

/**
 * A stand-in for the bridge's public address that the test can switch off: while off, each bridge call it refuses
 * goes to a loopback port nothing listens on, so it fails as a refused connection really does (or, while failing, is
 * answered with an HTTP error by the stand-in itself). The Auth and
 * Firestore emulators keep answering, since the app's Firebase traffic does not pass through this fetch. With the
 * network dropped, the Firebase traffic is not cut either: the app reaches none of it before a bridge call answers.
 */
export async function switchableBridge(): Promise<SwitchableBridge> {
  const refusingHost = `127.0.0.1:${await closedPort()}`;
  // The calls kept from the bridge, and how each of them is answered instead; none is kept until the test switches.
  let keeps: (target: URL) => boolean = () => false;
  let answerKept: KeptCallAnswer = refuseConnection;
  let online = true;
  const calledPaths: string[] = [];
  function bridgeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
    const target = new URL(url);
    calledPaths.push(target.pathname);
    return keeps(target) ? answerKept(target, init) : fetch(url, init);
  }
  function keepFromBridge(path: string | undefined, answer: KeptCallAnswer): void {
    keeps = (target) => path === undefined || target.pathname === path;
    answerKept = answer;
  }
  function refuseConnection(target: URL, init?: RequestInit): Promise<Response> {
    target.host = refusingHost;
    return fetch(target, init);
  }
  function stopAnswering(path?: string): void {
    keepFromBridge(path, refuseConnection);
  }
  function answerAsApiVersion(bridgeVersion: number, path: string): void {
    keepFromBridge(path, (target, init) => {
      const update = compareApiVersions(requestedApiVersion(target, init), bridgeVersion);
      const body = { error: INCOMPATIBLE_API_VERSION_ERROR, update, apiVersion: bridgeVersion };
      return Promise.resolve(Response.json(body, { status: INCOMPATIBLE_API_VERSION_STATUS }));
    });
  }
  function answerAgain(): void {
    keeps = () => false;
  }
  function answerOnceAsExpiredSession(path: string): void {
    keepFromBridge(path, () => {
      answerAgain();
      const headers = { 'www-authenticate': EXPIRED_SESSION_CHALLENGE };
      return Promise.resolve(Response.json(EXPIRED_SESSION_BODY, { status: EXPIRED_SESSION_STATUS, headers }));
    });
  }
  function holdAnswers(path: string): HeldAnswers {
    let bridgeAnswered: () => void = () => {};
    let release: () => void = () => {};
    const answered = new Promise<void>((resolve) => (bridgeAnswered = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    keepFromBridge(path, async (target, init) => {
      const answer = await fetch(target, init);
      bridgeAnswered();
      await released;
      return answer;
    });
    return { answered, release };
  }
  return {
    fetch: bridgeFetch,
    calledPaths,
    isOnline: () => online,
    stopAnswering,
    failWith: (status, path) => keepFromBridge(path, () => Promise.resolve(new Response(FAILING_BRIDGE_BODY, { status }))),
    holdAnswers,
    answerAsApiVersion,
    answerOnceAsExpiredSession,
    answerAgain,
    dropNetwork() {
      online = false;
      stopAnswering();
    },
    restoreNetwork() {
      online = true;
      answerAgain();
    },
  };
}

/** The API version a bridge call says the app speaks: a GET carries it in its query, a POST in its JSON body. */
function requestedApiVersion(target: URL, init?: RequestInit): number {
  const inQuery = target.searchParams.get('apiVersion');
  return Number(inQuery ?? (JSON.parse(String(init?.body)) as { apiVersion: unknown }).apiVersion);
}

/** How many bridge-session refreshes (token requests) the app has sent through this stand-in so far. */
export function tokenRequestCount(bridge: SwitchableBridge): number {
  return callsTo(bridge, TOKEN_ENDPOINT_PATH);
}

/** How many calls the app has made to this path through the stand-in so far (answered or not). */
export function callsTo(bridge: SwitchableBridge, path: string): number {
  return bridge.calledPaths.filter((called) => called === path).length;
}

/** A confirmation alert stand-in (AlertStandIn) for the launch options. */
export function alertStandIn(): AlertStandIn {
  const shown: ConfirmAlert[] = [];
  let answer: ((button: number) => void) | undefined;
  function confirm(alert: ConfirmAlert): Promise<number> {
    shown.push(alert);
    return new Promise<number>((resolve) => (answer = resolve));
  }
  function choose(button: string): void {
    const index = shown.at(-1)?.buttons.indexOf(button) ?? -1;
    if (answer === undefined || index < 0) throw new Error(`no open alert has a "${button}" button`);
    answer(index);
    answer = undefined;
  }
  return { confirm, shown, choose };
}

/** The F002 sign-in for this client: the owner approves on the consent page and the client exchanges its code. */
export async function signIn(clientId: string, idToken: string): Promise<TokenPair> {
  return exchangeForTokens(clientId, await authorizeWith(clientId, idToken));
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
  // A request left queued would reach every later linked app's first snapshot.
  onTestFinished(() => deleteOutboxDocument(id));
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

/** The type and status of each recorded change to this send request, in arrival order. */
export function changesTo(changes: SeenChange[], id: string): [SeenChange['type'], string][] {
  return changes.filter((change) => change.id === id).map(({ type, status }) => [type, status]);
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
 * The app holds no live link: it is not signed in to Firebase and holds no open send requests, and one created now
 * does not reach it within the realtime budget.
 */
export async function expectLinkClosed(app: BridgeApp): Promise<void> {
  expect(app.firebaseUser).toBeNull();
  expect(app.openSendRequests.size).toBe(0);
  const changes = recordOutboxChanges(app);
  const request = await createSendRequest();
  await delay(REALTIME_BUDGET_MS);
  expect(changesTo(changes, request.id)).toEqual([]);
  expect(app.openSendRequests.size).toBe(0);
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

/** Resolves once the menu's status and detail lines start with `lines`, failing after `timeoutMs`. */
export function waitForMenuLines(app: BridgeApp, lines: string[], timeoutMs = REFRESH_WAIT_MS): Promise<void> {
  return vi.waitFor(() => expect(menuShown(app).lines.slice(0, lines.length)).toEqual(lines), { timeout: timeoutMs, interval: 50 });
}

/** Writes when this app connected and was last used to its bridge record, as an administrator; a registration also gets its creation time. */
export function setTimes(clientId: string, { connectedAt, lastUsedAt }: Times, { registeredAt }: { registeredAt?: number } = {}): Promise<void> {
  return writeClientRecord(clientId, {
    lastSeenAt: timestamp(connectedAt),
    lastUsedAt: timestamp(lastUsedAt),
    ...(registeredAt === undefined ? {} : { createdAt: timestamp(registeredAt) }),
  });
}

/** A Firestore REST timestamp value for this time. */
export function timestamp(epochMs: number): { timestampValue: string } {
  return { timestampValue: new Date(epochMs).toISOString() };
}

/** How much the bridge has logged so far: where bridgeLogSince starts reading. */
export async function bridgeLogSize(): Promise<number> {
  return (await stat(BRIDGE_LOG)).size;
}

/** What the bridge (every emulator, the function included) has logged in this run since `offset` (the whole log when omitted). */
export async function bridgeLogSince(offset = 0): Promise<string> {
  return (await readFile(BRIDGE_LOG)).subarray(offset).toString('utf8');
}

// How long a log may take to show a line the test expects, and how often the bridge's log is read meanwhile.
export const LOG_WAIT_MS = 5_000;
const BRIDGE_LOG_POLL_MS = 250;

/** The result of this check on the bridge's log lines since `offset`, once it stops throwing; fails if that is not within LOG_WAIT_MS. */
export function bridgeLogLinesWithin<T>(offset: number, check: (lines: string[]) => T): Promise<T> {
  return vi.waitFor(async () => check((await bridgeLogSince(offset)).split('\n')), { timeout: LOG_WAIT_MS, interval: BRIDGE_LOG_POLL_MS });
}

/** This consent page shows the app's name (this Mac app's unless another is given) as the client asking for access. */
export function expectConsentPageShowsAppName(html: string, name = APP_NAME): void {
  expect(html).toContain(`<span class="client" id="client">${name}</span>`);
}

/** The owner signs in with Google and approves on this consent page; the browser follows the redirect back to the app. */
export async function approveOnConsentPage(html: string, idToken: string): Promise<void> {
  const redirect = await approvalRedirect(pendingRequest(html), idToken);
  const returned = await fetch(redirect);
  if (!returned.ok) throw new Error(`the app's return address answered HTTP ${returned.status}`);
}

/**
 * The owner chooses "Sign In…": the menu shows "Signing in…", and the browser opens once since its first `opensBefore`
 * pages, on the bridge's consent page showing the app's name. The owner never finishes there, so that sign-in times
 * out and leaves nothing running.
 */
export async function expectSignInStartsAgain({ app, browser }: LaunchedApp, opensBefore: number): Promise<void> {
  const signingIn = chooseFromMenu(app, 'Sign In…');
  await waitForMenuLines(app, ['Signing in…', 'Finish in your browser.'], UNFINISHED_SIGN_IN_TIMEOUT_MS);
  const consentUrl = onlyPageOpenedAfter(browser, opensBefore);
  expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
  expectConsentPageShowsAppName(await (await fetch(consentUrl)).text());
  await expect(signingIn).rejects.toThrow('the browser sign-in timed out');
}

/** The one page the browser was asked to open after its first `count`; throws unless there is exactly one. */
export function onlyPageOpenedAfter({ opened }: LaunchedApp['browser'], count: number): URL {
  const [page, ...more] = opened.slice(count);
  if (!page || more.length > 0) throw new Error(`the browser was opened ${opened.length - count} times since, not once`);
  return page;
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

/** The launch's alert when the test names none: a step that shows one fails. */
function unexpectedAlert(alert: ConfirmAlert): Promise<number> {
  return Promise.reject(new Error(`no step expects the alert "${alert.message}"`));
}

/** A loopback port nothing listens on: the OS assigns a free one, and it is closed again at once. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (typeof address !== 'object' || address === null) throw new Error('the OS assigned no loopback port');
  return address.port;
}
