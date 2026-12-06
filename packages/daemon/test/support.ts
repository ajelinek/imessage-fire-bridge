// Emulator-suite harness for the Mac app's core: the app launched on a test keychain, its log lines captured, a test
// browser opener that only records the pages it is asked to open, and a stand-in for the native confirmation alert.
// Re-exports the test keychain and runners (keychain-support.ts) and the bridge stand-in (bridge-stand-in.ts).
// Bridge-side helpers (owner sign-in, consent page, Firestore writes) come from packages/function/test.
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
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
import type { AppOptions } from '../src/app-options.js';
import { BridgeApp } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import type { RunProcess } from '../src/keychain.js';
import type { OutboxChange } from '../src/link.js';
import type { Logger } from '../src/logger.js';
import type { ConfirmAlert } from '../src/menu.js';
import { recordingRunner, storedTokens, withTestKeychain, type TestKeychain, type TokenPair } from './keychain-support.js';
import { chooseFromMenu, menuShown } from './menu-support.js';
import { runsFoundIn, SENTINEL_RUN } from './sentinels.js';

export * from './menu-support.js';
export * from './revoke-support.js';
export * from './contacts-fixture.js';
export * from './sync-support.js';
export * from './keychain-support.js';
export * from './bridge-stand-in.js';

/** The launched app's core and everything it did that the test inspects. */
export type LaunchedApp = {
  app: BridgeApp;
  /** Every page the app asked the browser to open, in order; `firstOpen` resolves with the first one. */
  browser: { opened: URL[]; firstOpen: Promise<URL> };
  /** Every line the app logged, as information or as an error, in order. */
  logs: string[];
  /** The lines the app logged as errors, in order (also in `logs`). */
  errors: string[];
  /** The argv (command first) of every process the app started. */
  commands: string[][];
  /** Every exit code the app asked to exit with, in order. */
  exits: number[];
};
/**
 * What a test may set for the launch: the sign-in flow timeout, the outage retry delay and the connected-apps list's
 * least gap between fetches, shortened, the bridge's fetch, the check for whether the Mac has a network, the app's API
 * version, the confirmation alert (an alertStandIn's; when omitted, any alert fails the step that shows it), the
 * runner the app's `security` calls go through (recorded either way; the real one when omitted), the fixture Mac
 * the app syncs messages from (sync-support's withMacFixture; no sync when omitted), and (F012) how it sends: without
 * a runner of its own, its osascript runner refuses every send, so no test ever runs the real osascript. F024: the
 * permissions check's stand-in probes (permissions.test.ts); with none, the check is inert.
 */
type LaunchOptions = Partial<
  Pick<AppOptions, 'signInTimeoutMs' | 'retryDelayMs' | 'connectedAppsGapMs' | 'fetch' | 'isOnline' | 'apiVersion' | 'confirm' | 'messageSync' | 'send' | 'permissions'>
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
  /** The owner closes the open alert (presses Escape): it answers, as macOS does, with its cancel button. */
  close(): void;
};
/** A send request the test put in the bridge's outbox: its id (the requestId) and the recipient and text it carries. */
export type TestSendRequest = { id: string; to: string; text: string };
/** When an app connected and was last used, as epoch milliseconds. */
export type Times = { connectedAt: number; lastUsedAt: number };
/** An outbox change the app delivered, stamped with when it arrived. */
export type SeenChange = OutboxChange & { at: number };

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

/** Builds the emulator app on this test keychain, as a launch would, without starting it; launch again for a restart. */
function launchApp(keychain: TestKeychain, { run: underlyingRun, ...options }: LaunchOptions = {}): LaunchedApp {
  const { run: recordedRun, commands } = recordingRunner(underlyingRun);
  const logs: string[] = [];
  const errors: string[] = [];
  const exits: number[] = [];
  const opened: URL[] = [];
  let resolveFirstOpen: (url: URL) => void = () => {};
  const firstOpen = new Promise<URL>((resolve) => (resolveFirstOpen = resolve));
  const logger: Logger = {
    info: (line) => logs.push(line),
    error: (line) => {
      logs.push(line);
      errors.push(line);
    },
  };
  function openBrowser(url: URL): void {
    opened.push(url);
    resolveFirstOpen(url);
  }
  const app = new BridgeApp({
    confirm: unexpectedAlert,
    ...options,
    // After the spread, so a test's own send timings never drop the refusing runner for real osascript.
    send: { run: refusedOsascript, ...options.send },
    bridge: bridgeTarget('emulator'),
    keychain: { path: keychain.path, run: recordedRun },
    openBrowser,
    logger,
    exit: (code) => exits.push(code),
  });
  return { app, browser: { opened, firstOpen }, logs, errors, commands, exits };
}

// The osascript runner of an app launched without its own (F012): a test never sends a real text.
function refusedOsascript(): never {
  throw new Error('a test ran osascript without a Messages stand-in');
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
  function close(): void {
    const open = shown.at(-1);
    choose(open?.buttons[open.cancelId] ?? '');
  }
  return { confirm, shown, choose, close };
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

/**
 * Creates a send request in the bridge's outbox, as the bridge's function would, with its own recipient and text, queued
 * unless given another open status.
 */
export async function createSendRequest(status = 'queued'): Promise<TestSendRequest> {
  const id = randomUUID();
  const request = { id, to: `${id.slice(0, 8)}@recipient.test`, text: `live link text ${id}` };
  const now = { timestampValue: new Date().toISOString() };
  await writeFirestoreDocument(`outbox/${id}`, {
    to: { stringValue: request.to },
    text: { stringValue: request.text },
    status: { stringValue: status },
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

/**
 * The result of this check on the bridge's log lines since `offset`, once it stops throwing; fails if that is not
 * within LOG_WAIT_MS.
 */
export function bridgeLogLinesWithin<T>(offset: number, check: (lines: string[]) => T): Promise<T> {
  return vi.waitFor(async () => check((await bridgeLogSince(offset)).split('\n')), { timeout: LOG_WAIT_MS, interval: BRIDGE_LOG_POLL_MS });
}

/**
 * Neither the app's log nor the bridge's log since `offset` contains any run of SENTINEL_RUN characters of these
 * secrets; the bridge's log is read once it has logged a sync call's request.
 */
export async function expectNoSecretRunsInLogs(appLogs: string[], offset: number, secrets: string[]): Promise<void> {
  const bridgeLog = await bridgeLogLinesWithin(offset, (lines) => {
    expect(lines).toContainEqual(expect.stringContaining('http POST /trpc'));
    return lines.join('\n');
  });
  for (const searched of [appLogs.join('\n'), bridgeLog]) expect(runsFoundIn(searched, secrets, SENTINEL_RUN)).toEqual([]);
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

/**
 * The owner chooses "Sign In…" from the menu and signs in with their Google account on the one page the browser opens
 * since its first `opensBefore` pages; resolves once the app has acted on the sign-in.
 */
export async function signInFromMenu({ app, browser }: LaunchedApp, opensBefore = browser.opened.length): Promise<void> {
  const signingIn = chooseFromMenu(app, 'Sign In…');
  const consentUrl = await vi.waitFor(() => onlyPageOpenedAfter(browser, opensBefore), { timeout: UNFINISHED_SIGN_IN_TIMEOUT_MS });
  await approveOnConsentPage(await (await fetch(consentUrl)).text(), await ownerIdToken());
  await signingIn;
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
