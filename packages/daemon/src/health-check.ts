// F027: the Mac app's end-to-end health check, run only when the owner asks (the tray popover's Health Check panel). One
// run checks, in order: sign-in and the live link (from the app's status), what macOS allows (an explicit permissions
// check), then, only with a handle the owner named in that run, a test send to it (queued through outbox.create and
// confirmed sent by Messages on this Mac), that message reaching the cloud copy (read.messagesSince from a cursor taken
// before the send), search finding it (read.searchMessages by the run's token) and its delivery (outbox.status). Each
// step ends passed, failed or skipped; a failed or skipped step names the part of the system to look at and one fix
// hint, all copy kept here in one table keyed by reason. The test text is fixed and self-identifying around a fresh
// letters-only token (so search finds only this run's message, and it never looks like a one-time code); the next
// run's text is minted ahead, so what the panel shows is what is sent. Safety: nothing is sent without a handle given to
// that run; a check that ends without the text sent cancels its request, so nothing goes out later; one run at a time
// (a run asked for while one runs is that run); every poll is bounded. The handle the owner last ran with is kept in
// memory only, to offer back. Every bridge call goes through the app's callBridge. Nothing here logs: neither the handle
// nor the text.
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { compareApiVersions } from '../../function/src/api-contract.js';
import type { SendStatus } from '../../function/src/outbox-store.js';
import type { AppStatus } from './app-status.js';
import type { BridgeApp } from './app.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import { PERMISSION_IDS, type PermissionId, type PermissionView } from './permissions.js';
import { cancelSend, createSend, messagesSince, searchMessages, sendStatus } from './trpc.js';

/** The steps, in the order a run takes them. */
export const HEALTH_STEP_IDS = ['signIn', 'link', 'permissions', 'send', 'cloudCopy', 'search', 'delivered'] as const;
export type HealthStepId = (typeof HEALTH_STEP_IDS)[number];
export type HealthStepStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
/** One step: its status, and for a failed or skipped one the part to look at and a fix hint; how long it took once done. */
export type HealthStepView = { id: HealthStepId; status: HealthStepStatus; part: string | null; hint: string | null; durationMs: number | null };
/** A finished run: every step passed, one failed, or none failed but some skipped. */
export type HealthOutcome = 'passed' | 'failed' | 'incomplete';
/**
 * What the check shows: whether a run runs, when the last one started and finished (epoch ms), the handle the owner last
 * ran with (memory only), the exact text the next run sends, what the last run sent and to whom (none when it sent
 * nothing), whether every send is paused (undefined: not known), the last run's outcome (none before one ends) and steps.
 */
export type HealthCheckView = {
  running: boolean;
  startedAt: number | undefined;
  finishedAt: number | undefined;
  handle: string | undefined;
  text: string;
  testSend: { to: string; text: string } | undefined;
  paused: boolean | undefined;
  outcome: HealthOutcome | undefined;
  steps: HealthStepView[];
};
/** How often a run polls, and how long each waiting step waits (shortened by tests). */
export type HealthCheckOptions = { pollMs?: number; sentTimeoutMs?: number; cloudCopyTimeoutMs?: number; searchTimeoutMs?: number; deliveredTimeoutMs?: number };
/** The app core a run reads and calls through (main.ts's BridgeApp). */
export type HealthCheckCore = Pick<BridgeApp, 'status' | 'permissions' | 'sendPause' | 'callBridge'>;

// A step's result: passed, or failed or skipped for a reason (its part and hint; a hint of its own when given).
type StepResult = { status: 'passed' } | { status: 'failed' | 'skipped'; reason: Reason; hint?: string };
// What one run carries from step to step: the handle and token it was given, when it started, whether its link check
// passed or a bridge call failed, and once queued, the request, the cursor taken before it, and the sent message.
type Run = {
  handle: string | undefined;
  token: string;
  text: string;
  startedAtMs: number;
  linked: boolean;
  linkLost: boolean;
  requestId?: string;
  cursor?: string;
  guid?: string;
  sentAtMs?: number;
};
type Settings = Required<HealthCheckOptions>;

const DEFAULTS: Settings = { pollMs: 2_000, sentTimeoutMs: 90_000, cloudCopyTimeoutMs: 60_000, searchTimeoutMs: 30_000, deliveredTimeoutMs: 120_000 };
// A search looks from this long before the run started, for slack between the Mac's clock and the stored sent times.
const SEARCH_SLACK_MS = 5 * 60 * 1_000;
// The token: a prefix and this many random lowercase letters (no digits, so the text never reads as a one-time code).
const TOKEN_PREFIX = 'hc';
const TOKEN_LETTERS = 10;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
// The request statuses that end the test send, sent or not, and the reason a request fails at once for its recipient.
const SENT: readonly string[] = ['sent', 'delivered'];
const NOT_SENT: readonly string[] = ['failed', 'unconfirmed', 'cancelled'];
const INVALID_RECIPIENT = 'invalid_recipient';
// The HTTP status of the bridge refusing a create's input (its recipient), as against the session or an outage.
const BAD_REQUEST = 400;
// Each permission's name, as the Permissions panel shows it.
const PERMISSION_NAMES: Readonly<Record<PermissionId, string>> = { fullDiskAccess: 'Full Disk Access', automation: 'Automation for Messages', accessibility: 'Accessibility' };

// Every failed or skipped step's part to look at and fix hint, by reason.
const COPY = {
  starting: ['Sign-in', 'The app is still starting; run the check again in a moment.'],
  signedOut: ['Sign-in', 'Choose Sign In… in the menu bar menu.'],
  bridgeEnded: ['Sign-in', 'The bridge ended this sign-in; choose Sign In… in the menu bar menu.'],
  signingIn: ['Sign-in', 'Finish signing in in your browser, then run the check again.'],
  keychainLocked: ['Keychain', 'Choose Unlock Keychain… in the menu bar menu.'],
  needsSignIn: ['Sign-in', 'Needs sign-in first; fix the step above, then run the check again.'],
  networkDown: ['Network', 'Check this Mac’s internet connection; the bridge reconnects on its own.'],
  bridgeUnreachable: ['Bridge (Cloud Function)', 'Check the bridge is deployed and reachable; the app retries on its own.'],
  updateApp: ['App and bridge versions', 'Update the app: its API version is older than the bridge’s.'],
  redeployBridge: ['App and bridge versions', 'Redeploy the bridge: its API version is older than the app’s.'],
  permissions: ['macOS permissions', 'Open the Permissions tab to allow them, or to check again.'],
  noHandle: ['Recipient', 'Enter a phone number or email you control to include a test send.'],
  needsLink: ['Live link', 'Needs the live link; fix the step above, then run the check again.'],
  paused: ['Send pause', 'Turn off Pause All Sends in the menu bar menu, then run the check again.'],
  recipient: ['Recipient', 'Check the handle is a phone number or email you control.'],
  sendFailed: ['Messages on this Mac', 'Messages couldn’t send the test text; see History for the reason.'],
  sendTimeout: ['Messages on this Mac', 'Messages didn’t confirm the send in time; check Messages is signed in and Automation is allowed.'],
  linkFailed: ['Live link', 'A call to the bridge failed; check the menu shows Linked, then run the check again.'],
  linkLost: ['Live link', 'Needs the live link, which failed in a step above.'],
  needsSend: ['Test send', 'Needs the test send.'],
  syncTimeout: ['Message sync', 'The sent message didn’t reach the cloud copy; check Full Disk Access and the Status tab’s last sync.'],
  stale: ['Message sync', 'A rebuild is running or just ran; run the check again after it finishes.'],
  needsCloudCopy: ['Message sync', 'Needs the message in the cloud copy.'],
  searchTimeout: ['Search', 'The message is in the cloud copy but search didn’t find it; check the search indexes are deployed (setup step 4).'],
  delivery: ['Delivery', 'Messages sent it but no delivery receipt arrived; check the handle is yours and reachable over iMessage (SMS may never report delivery).'],
} as const satisfies Record<string, readonly [string, string]>;
type Reason = keyof typeof COPY;

const PASSED: StepResult = { status: 'passed' };
const failed = (reason: Reason, hint?: string): StepResult => ({ status: 'failed', reason, ...(hint !== undefined && { hint }) });
const skipped = (reason: Reason): StepResult => ({ status: 'skipped', reason });

/** A fresh token: the prefix and random lowercase letters. */
function newToken(): string {
  return TOKEN_PREFIX + Array.from({ length: TOKEN_LETTERS }, () => LETTERS[randomInt(LETTERS.length)]).join('');
}

/** The fixed, self-identifying test text around a token. */
function testText(token: string): string {
  return `iMessage Fire Bridge health check ${token}. You can delete this message.`;
}

function pendingSteps(): HealthStepView[] {
  return HEALTH_STEP_IDS.map((id) => ({ id, status: 'pending', part: null, hint: null, durationMs: null }));
}

export class HealthCheck {
  private readonly settings: Settings;
  private readonly listeners = new Set<() => void>();
  private next = newToken();
  private inFlight: Promise<void> | undefined;
  private running = false;
  private steps = pendingSteps();
  private startedAt: number | undefined;
  private finishedAt: number | undefined;
  private remembered: string | undefined;
  private testSend: HealthCheckView['testSend'];

  constructor(
    private readonly core: HealthCheckCore,
    options: HealthCheckOptions = {},
  ) {
    this.settings = { ...DEFAULTS, ...options };
    core.sendPause.onChange(() => this.changed());
  }

  get view(): HealthCheckView {
    const { running } = this;
    return {
      running,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      handle: this.remembered,
      text: testText(this.next),
      testSend: this.testSend,
      paused: this.core.sendPause.paused,
      outcome: running || this.finishedAt === undefined ? undefined : outcomeOf(this.steps),
      steps: this.steps.map((step) => ({ ...step })),
    };
  }

  /** Each change to the view, until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Runs the check, with a test send to this handle only when one is given (blank counts as none); resolves once it has
   * finished, never rejecting. While a run runs, resolves with that run and starts nothing.
   */
  run(handle?: string): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight;
    const run = this.begin(handle?.trim() || undefined);
    this.inFlight = this.runSteps(run).finally(() => {
      this.inFlight = undefined;
      this.running = false;
      this.finishedAt = Date.now();
      this.changed();
    });
    return this.inFlight;
  }

  // A new run on this handle, with the text announced for it; the next run gets a fresh token.
  private begin(handle: string | undefined): Run {
    const token = this.next;
    this.next = newToken();
    this.steps = pendingSteps();
    this.startedAt = Date.now();
    this.finishedAt = undefined;
    this.testSend = undefined;
    this.running = true;
    if (handle !== undefined) this.remembered = handle;
    this.changed();
    return { handle, token, text: testText(token), startedAtMs: this.startedAt, linked: false, linkLost: false };
  }

  private async runSteps(run: Run): Promise<void> {
    const signedIn = await this.step(run, 'signIn', async () => signInResult(this.core.status));
    run.linked = await this.step(run, 'link', async () => (signedIn ? linkResult(this.core.status) : skipped('needsSignIn')));
    await this.step(run, 'permissions', () => this.permissionsResult());
    await this.step(run, 'send', () => this.sendResult(run));
    const synced = await this.step(run, 'cloudCopy', () => this.cloudCopyResult(run));
    await this.step(run, 'search', () => (synced ? this.searchResult(run) : Promise.resolve(skipped(dependencyReason(run, 'needsCloudCopy')))));
    await this.step(run, 'delivered', () => this.deliveredResult(run));
  }

  // Runs one step, showing it running and then its result; a bridge call failing fails it (Live link). Answers whether it passed.
  private async step(run: Run, id: HealthStepId, body: () => Promise<StepResult>): Promise<boolean> {
    this.setStep(id, { status: 'running' });
    const started = Date.now();
    const result = await body().catch(() => {
      run.linkLost = true;
      return failed('linkFailed');
    });
    this.setStep(id, { ...stepCopy(result), durationMs: Date.now() - started });
    return result.status === 'passed';
  }

  private setStep(id: HealthStepId, change: Partial<HealthStepView>): void {
    this.steps = this.steps.map((step) => (step.id === id ? { ...step, ...change } : step));
    this.changed();
  }

  // Permissions are local, so they are checked explicitly whatever the link did.
  private async permissionsResult(): Promise<StepResult> {
    await this.core.permissions.check(true);
    return permissionsResult(this.core.permissions.view.permissions);
  }

  // The test send: only to the run's handle, while linked and not paused; cancelled unless Messages sent it.
  private async sendResult(run: Run): Promise<StepResult> {
    if (run.handle === undefined) return skipped('noHandle');
    if (!run.linked) return skipped('needsLink');
    if (this.core.sendPause.paused === true) return skipped('paused');
    run.cursor = (await this.call((options) => messagesSince(options, {}))).cursor ?? undefined;
    const requestId = randomUUID();
    let result: StepResult | undefined;
    try {
      result = (await this.create(run, run.handle, requestId)) ?? (await this.sentResult(run, requestId));
      return result;
    } finally {
      // Never a request left to go out later: one not sent is cancelled if it still can be, even when the create failed
      // (the bridge may have stored it and only its answer was lost); the cancel's refusal or NOT_FOUND is ignored.
      if (result?.status !== 'passed') await this.call((options) => cancelSend(options, requestId)).catch(() => undefined);
    }
  }

  // Queues the run's text to its handle; answers the failure when the bridge refuses its input (HTTP 400: the
  // recipient), while any other failure (another refusal, the network) rethrows to fail the step as the live link.
  private async create(run: Run, to: string, requestId: string): Promise<StepResult | undefined> {
    this.testSend = { to, text: run.text };
    this.changed();
    try {
      await this.call((options) => createSend(options, { requestId, to, text: run.text }));
      run.requestId = requestId;
      return undefined;
    } catch (error) {
      if (error instanceof BridgeRefusalError && error.status === BAD_REQUEST) return failed('recipient');
      throw error;
    }
  }

  // Waits for Messages to send the request (or fail it), keeping the sent message's guid.
  private async sentResult(run: Run, requestId: string): Promise<StepResult> {
    const ended = await this.poll(async () => {
      const status = await this.call((options) => sendStatus(options, requestId));
      return SENT.includes(status.status) || NOT_SENT.includes(status.status) ? status : undefined;
    }, this.settings.sentTimeoutMs);
    if (ended === undefined) return failed('sendTimeout');
    if (!SENT.includes(ended.status)) return notSentResult(ended);
    run.guid = ended.sentMessageGuid ?? undefined;
    run.sentAtMs = Date.now();
    return PASSED;
  }

  // Follows the cloud copy from the cursor taken before the send until the sent message appears.
  private async cloudCopyResult(run: Run): Promise<StepResult> {
    if (run.guid === undefined) return skipped(dependencyReason(run, 'needsSend'));
    const found = await this.poll(() => this.syncedPage(run), this.settings.cloudCopyTimeoutMs);
    if (found === 'stale') return failed('stale');
    return found === 'found' ? PASSED : failed('syncTimeout');
  }

  // Reads every page since the run's cursor, advancing it: found, stale (a rebuild ran), or undefined (not yet).
  private async syncedPage(run: Run): Promise<'found' | 'stale' | undefined> {
    for (;;) {
      const page = await this.call((options) => messagesSince(options, { cursor: run.cursor }));
      if (page.stale) return 'stale';
      run.cursor = page.cursor;
      if (page.messages.some(({ messageGuid }) => messageGuid === run.guid)) return 'found';
      if (!page.hasMore) return undefined;
    }
  }

  // Searches by the run's token until the sent message is a hit.
  private async searchResult(run: Run): Promise<StepResult> {
    const after = new Date(run.startedAtMs - SEARCH_SLACK_MS).toISOString();
    const found = await this.poll(async () => {
      const { messages } = await this.call((options) => searchMessages(options, { query: run.token, after }));
      return messages.some(({ messageGuid }) => messageGuid === run.guid) || undefined;
    }, this.settings.searchTimeoutMs);
    return found ? PASSED : failed('searchTimeout');
  }

  // Waits for the request to be delivered, its time counted from when the send passed (so a whole run is bounded).
  private async deliveredResult(run: Run): Promise<StepResult> {
    const { requestId, sentAtMs } = run;
    if (run.linkLost || requestId === undefined || sentAtMs === undefined) return skipped(dependencyReason(run, 'needsSend'));
    const ended = await this.poll(async () => {
      const { status } = await this.call((options) => sendStatus(options, requestId));
      return status === 'delivered' || status === 'failed' ? status : undefined;
    }, sentAtMs + this.settings.deliveredTimeoutMs - Date.now());
    return ended === 'delivered' ? PASSED : failed('delivery');
  }

  private call<T>(request: (options: BridgeCallOptions) => Promise<T>): Promise<T> {
    return this.core.callBridge(request);
  }

  // Reads (at least once) until it answers something, every pollMs, for at most timeoutMs; undefined when the time ran out.
  private async poll<T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const answer = await read();
      if (answer !== undefined) return answer;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await delay(Math.min(this.settings.pollMs, left));
    }
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

/** Signed in whenever the Keychain holds a session: linked, an outage or an API mismatch. */
function signInResult(status: AppStatus | undefined): StepResult {
  switch (status?.state) {
    case undefined:
      return failed('starting');
    case 'signedOut':
      return failed(status.reason === 'bridgeEnded' ? 'bridgeEnded' : 'signedOut');
    case 'signingIn':
    case 'keychainLocked':
      return failed(status.state);
    default:
      return PASSED;
  }
}

/** The live link: open only while linked; an outage or a mismatch names what to look at. */
function linkResult(status: AppStatus | undefined): StepResult {
  if (status?.state === 'linked') return PASSED;
  if (status?.state === 'apiMismatch') return failed(compareApiVersions(status.appVersion, status.bridgeVersion) === 'update-app' ? 'updateApp' : 'redeployBridge');
  return failed(status?.state === 'networkDown' ? 'networkDown' : 'bridgeUnreachable');
}

/** Every permission granted, or the ones not allowed and not checked, by name. */
function permissionsResult(permissions: PermissionView[]): StepResult {
  const named = (status: PermissionView['status']) => PERMISSION_IDS.filter((id) => permissions.find((permission) => permission.id === id)?.status === status).map((id) => PERMISSION_NAMES[id]);
  const [missing, unknown] = [named('missing'), named('unknown')];
  if (missing.length === 0 && unknown.length === 0) return PASSED;
  const lines = [...(missing.length > 0 ? [`Not allowed: ${missing.join(', ')}.`] : []), ...(unknown.length > 0 ? [`These couldn’t be checked: ${unknown.join(', ')}.`] : [])];
  return failed('permissions', `${lines.join(' ')} ${COPY.permissions[1]}`);
}

/** A request that ended unsent or unconfirmed: refused at once for its recipient, failed, cancelled or maybe sent. */
function notSentResult({ status, reason }: SendStatus): StepResult {
  if (reason === INVALID_RECIPIENT) return failed('recipient');
  const why = reason === null ? status : `${status}: ${reason}`;
  if (status === 'unconfirmed') return failed('sendFailed', `The test text may have been sent but couldn’t be confirmed (${why}); check Messages.`);
  return failed('sendFailed', `Messages couldn’t send the test text (${why}); see History for the reason.`);
}

/** Why a step that needs an earlier one is skipped: the live link lost, or that step. */
function dependencyReason(run: Run, needs: Reason): Reason {
  return run.linkLost ? 'linkLost' : needs;
}

/** A result as the step shows it: the part and hint of a failed or skipped one. */
function stepCopy(result: StepResult): Pick<HealthStepView, 'status' | 'part' | 'hint'> {
  if (result.status === 'passed') return { status: 'passed', part: null, hint: null };
  const [part, hint] = COPY[result.reason];
  return { status: result.status, part, hint: result.hint ?? hint };
}

/** A finished run's outcome: failed when a step failed, incomplete when one was skipped, else passed. */
function outcomeOf(steps: HealthStepView[]): HealthOutcome {
  if (steps.some(({ status }) => status === 'failed')) return 'failed';
  return steps.some(({ status }) => status === 'skipped') ? 'incomplete' : 'passed';
}
