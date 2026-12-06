// F027 TS001-TS010: the end-to-end health check (health-check.ts) and its popover panel (health-check-panel.ts). The
// runs that send do so on the emulator bridge with the linked app, a fixture Mac and the Messages stand-in
// (send-support.ts's withSendingApp), so no test runs the real osascript or sends a real text; the permissions check
// runs on macOS stand-ins that answer only its probe. The states the linked app cannot easily reach (signed out,
// signing in, keychain locked, an outage, an API mismatch) run on a core stand-in: the status as given, a permissions
// check on stand-ins, an unread send pause and a callBridge that records each call and refuses it. The panel runs on
// the popover's controller stand-ins (popover-support.ts), its intents invoked as the page's preload would. Every run's
// polls and timeouts are shortened.
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import { MAX_HANDLE_LENGTH } from '../../function/src/api-contract.js';
import { clearOutbox, outboxDocuments } from '../../function/test/support.js';
import type { AppStatus } from '../src/app-status.js';
import type { BridgeApp } from '../src/app.js';
import { HEALTH_CHECK_CHANNELS, HEALTH_CHECK_PANEL_ID, healthCheckPanel, type HealthCheckSnapshot } from '../src/health-check-panel.js';
import { HealthCheck, HEALTH_STEP_IDS, type HealthCheckOptions, type HealthStepId } from '../src/health-check.js';
import { consoleLogger } from '../src/logger.js';
import { menuFor, type MenuIntents } from '../src/menu.js';
import { isOneTimeCode } from '../src/one-time-code.js';
import { AUTOMATION_PROBE_SCRIPT, PermissionCheck, type PermissionCheckOptions } from '../src/permissions.js';
import { INTENT_REFUSED, POPOVER_SELECT_CHANNEL } from '../src/popover-window.js';
import { OSASCRIPT } from '../src/send-core.js';
import { SendPause } from '../src/send-pause.js';
import { latestSnapshot, openedPopover, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { osascriptCalls, resumeWhenFinished, sendArgs, useSendSettings, withSendingApp, type Sending } from './send-support.js';
import { chooseFromMenu, clickMenuItem, HEALTH_CHECK_ITEM, JANE, linkOwner, NO_INTENTS, withLaunchedApp } from './support.js';

// A run's polls and timeouts, shortened from 2 s and 90 s, 60 s, 30 s and 120 s; and the shorter ones a step that is to
// fail waits out.
const QUICK: HealthCheckOptions = { pollMs: 100, sentTimeoutMs: 10_000, cloudCopyTimeoutMs: 15_000, searchTimeoutMs: 10_000, deliveredTimeoutMs: 20_000 };
const SHORT_MS = 2_500;
const RUN_TIMEOUT_MS = 90_000;
// The test text: fixed words around a fresh letters-only token.
const TEST_TEXT = /^iMessage Fire Bridge health check (hc[a-z]{10})\. You can delete this message\.$/;
const LINKED: AppStatus = { state: 'linked', host: 'bridge.example' };
const BRIDGE_STEPS: HealthStepId[] = ['send', 'cloudCopy', 'search', 'delivered'];
type StepRow = { id: HealthStepId; status: string; part: string | null };
type OutboxRow = { to: unknown; text: unknown; status: unknown };

/** The permissions check's macOS stand-ins: Full Disk Access, Automation (its probe only) and Accessibility, each allowed unless named. */
function macPermissions(missing: ('fullDiskAccess' | 'accessibility')[] = []): PermissionCheckOptions {
  return {
    fullDiskAccess: () => !missing.includes('fullDiskAccess'),
    accessibility: () => !missing.includes('accessibility'),
    run: async (command, args) => {
      if (command !== OSASCRIPT || args[1] !== AUTOMATION_PROBE_SCRIPT) throw new Error(`a permission check ran ${command}`);
      return { status: 0, stdout: 'checked\n', stderr: '' };
    },
  };
}

/** Runs the body on the linked sending app (every permission allowed unless given), the outbox empty before and after. */
async function withHealthApp(body: (sending: Sending) => Promise<void>, options: { fetch?: FetchLike; permissions?: PermissionCheckOptions } = {}): Promise<void> {
  await clearOutbox();
  onTestFinished(() => clearOutbox());
  await withSendingApp(body, { permissions: macPermissions(), ...options });
}

/** The Health Check panel on this check, on the popover's controller stand-ins, opened with its page ready. */
function healthStand(check: HealthCheck): PopoverStandIn {
  return openedPopover([healthCheckPanel(check)]);
}

function healthSnapshot(stand: PopoverStandIn): HealthCheckSnapshot {
  const snapshot = latestSnapshot(stand, HEALTH_CHECK_CHANNELS.snapshot) as HealthCheckSnapshot | undefined;
  if (snapshot === undefined) throw new Error('the panel published no snapshot');
  return snapshot;
}

/** The run intent with this input, answered once the run has started; resolves with the snapshot once the run has finished. */
async function runFromPanel(stand: PopoverStandIn, input: unknown, timeout = RUN_TIMEOUT_MS): Promise<HealthCheckSnapshot> {
  expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, input)).toEqual({ ok: true });
  await vi.waitFor(() => expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: expect.any(String) }), { timeout, interval: 50 });
  return healthSnapshot(stand);
}

function stepRows(snapshot: HealthCheckSnapshot): StepRow[] {
  return snapshot.steps.map(({ id, status, part }) => ({ id, status, part }));
}

function stepOf(snapshot: HealthCheckSnapshot, id: HealthStepId): HealthCheckSnapshot['steps'][number] {
  const step = snapshot.steps.find((candidate) => candidate.id === id);
  if (step === undefined) throw new Error(`no ${id} step`);
  return step;
}

/** Every request in the bridge's outbox: its recipient, text and status. */
async function outboxRows(): Promise<OutboxRow[]> {
  const value = (field: Record<string, unknown> | undefined) => field?.['stringValue'];
  return (await outboxDocuments()).map(({ fields = {} }) => {
    const read = (name: string) => value(fields[name] as Record<string, unknown> | undefined);
    return { to: read('to'), text: read('text'), status: read('status') };
  });
}

/** Messages records delivery of the first row it writes, once it writes it (while a run waits). */
function deliverOnceSent({ mac, messages }: Pick<Sending, 'mac' | 'messages'>): Promise<void> {
  return vi.waitFor(
    () => {
      const [written] = messages.written;
      if (written === undefined) throw new Error('Messages wrote no row yet');
      mac.messages.markReceipt(written, 'delivered');
    },
    { timeout: RUN_TIMEOUT_MS, interval: 50 },
  );
}

/**
 * A core stand-in at this status: a permissions check on these stand-ins (every permission allowed unless given; null:
 * inert), an unread pause and a callBridge that records and refuses each call.
 */
function coreAt(status: AppStatus | undefined, permissions: PermissionCheckOptions | null = macPermissions()): { core: Pick<BridgeApp, 'status' | 'permissions' | 'sendPause' | 'callBridge'>; calls: unknown[] } {
  const calls: unknown[] = [];
  const refuse = <T>(request: unknown): Promise<T> => {
    calls.push(request);
    return Promise.reject(new Error('not linked'));
  };
  const check = new PermissionCheck(permissions ?? undefined);
  onTestFinished(() => check.stop());
  return { core: { status, permissions: check, sendPause: new SendPause({ logger: consoleLogger, call: refuse }), callBridge: refuse }, calls };
}

test('a run to an owner-named handle sends exactly one test text, which reaches the cloud copy, search and delivery, and every step passes @F027-TS001 @happyPath', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async (sending) => {
    const { launched, messages } = sending;
    // Given the linked app with every permission allowed, and the Health Check panel open.
    const stand = healthStand(new HealthCheck(launched.app, QUICK));
    const before = healthSnapshot(stand);
    // Then before any run it shows every step not run, no outcome, and the exact test text the next run sends.
    expect(before).toMatchObject({ state: 'loaded', running: false, startedAt: null, finishedAt: null, outcome: null, handle: null, testSend: null });
    expect(before.steps.map(({ id, status }) => [id, status])).toEqual(HEALTH_STEP_IDS.map((id) => [id, 'pending']));
    const announced = before.text;
    expect(announced).toMatch(TEST_TEXT);
    // And the text never looks like a one-time code (no digits, no code keyword).
    expect(isOneTimeCode({ senderHandle: null, text: announced })).toBe(false);
    expect(announced).not.toMatch(/\d/);

    // When the owner runs the check with their own handle, and Messages records the test text delivered once sent.
    const delivered = deliverOnceSent(sending);
    const after = await runFromPanel(stand, { handle: JANE });
    await delivered;

    // Then every step passed, with no part or hint, and the outcome is passed.
    expect(after.outcome).toBe('passed');
    expect(after.steps.map(({ id, status, part, hint }) => ({ id, status, part, hint }))).toEqual(HEALTH_STEP_IDS.map((id) => ({ id, status: 'passed', part: null, hint: null })));
    expect(Date.parse(after.finishedAt ?? '')).toBeGreaterThanOrEqual(Date.parse(after.startedAt ?? ''));
    // And exactly one request was queued, to that handle, with the announced text, which Messages sent once.
    expect(await outboxRows()).toEqual([{ to: JANE, text: announced, status: 'delivered' }]);
    expect(sendArgs(messages).map(([text]) => text)).toEqual([announced]);
    // And the panel shows what was sent and to whom, remembers the handle, and announces a fresh text for the next run.
    expect(after).toMatchObject({ handle: JANE, testSend: { to: JANE, text: announced } });
    expect(after.text).toMatch(TEST_TEXT);
    expect(after.text).not.toBe(announced);
    // And the app logged neither the handle nor the text's token.
    const token = TEST_TEXT.exec(announced)?.[1] ?? announced;
    expect(launched.logs.filter((line) => line.includes(JANE) || line.includes(token))).toEqual([]);
  }),
);

test('a run without a handle checks sign-in, the link and permissions, skips the test send and what needs it, and sends nothing @F027-TS002', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    const stand = healthStand(new HealthCheck(launched.app, QUICK));

    // When the owner runs the check with the field empty, then with no handle at all.
    for (const input of [{ handle: '  ' }, {}]) {
      const after = await runFromPanel(stand, input);

      // Then sign-in, the link and permissions passed, and the test send and every step after it was skipped with a hint.
      expect(after.outcome).toBe('incomplete');
      expect(after.steps.slice(0, 3).map(({ status }) => status)).toEqual(['passed', 'passed', 'passed']);
      for (const id of BRIDGE_STEPS) expect(stepOf(after, id)).toMatchObject({ status: 'skipped', part: expect.any(String), hint: expect.any(String) });
      expect(stepOf(after, 'send').hint).toMatch(/phone number or email/);
      expect(after.testSend).toBeNull();
    }
    // And no request was queued, and Messages was never asked to send.
    expect(await outboxRows()).toEqual([]);
    expect(osascriptCalls(messages)).toEqual([]);
  }),
);

test('opening the panel, a snapshot replay, the menu item and the app linking never run a check @F027-TS003', { timeout: RUN_TIMEOUT_MS }, async () => {
  await clearOutbox();
  // Given the app not linked yet (it has no Messages stand-in: any send would fail the test), and the panel's controller.
  await withLaunchedApp(async (launched) => {
    const check = new HealthCheck(launched.app, QUICK);
    const stand = popoverStandIn([healthCheckPanel(check)]);
    // When the popover opens and its page loads, the app links, the page reloads (a replay) and the owner chooses the
    // menu's "Run Health Check…".
    stand.controller.open();
    stand.windows[0]?.ready();
    await linkOwner(launched);
    stand.windows[0]?.ready();
    await chooseFromMenu(launched.app, HEALTH_CHECK_ITEM, undefined, stand.controller);
    stand.windows[0]?.ready();
    await delay(500);

    // Then the popover was told to select the Health Check panel, and no check ran: nothing started, nothing queued.
    expect(stand.windows[0]?.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([HEALTH_CHECK_PANEL_ID]);
    expect(healthSnapshot(stand)).toMatchObject({ running: false, startedAt: null, outcome: null });
    expect(check.view.steps.every(({ status }) => status === 'pending')).toBe(true);
    expect(await outboxRows()).toEqual([]);
  });
});

test('a malformed run intent is refused and runs nothing; a second run while one runs sends no second text; the remembered handle is never sent on its own @F027-TS003', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    const stand = healthStand(new HealthCheck(launched.app, { ...QUICK, deliveredTimeoutMs: SHORT_MS }));

    // When the page sends a run intent that is not a record, has a handle that is not a string, is too long or has a
    // control character, each is refused and nothing runs.
    for (const input of [null, 'run', [], { handle: 42 }, { handle: ['+15551234567'] }, { handle: 'a'.repeat(MAX_HANDLE_LENGTH + 1) }, { handle: '+1555\n1234567' }, { handle: 'me@example.com\u0000' }]) {
      expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, input)).toEqual(INTENT_REFUSED);
    }
    expect(healthSnapshot(stand)).toMatchObject({ running: false, startedAt: null });

    // When the owner runs the check twice while the first run runs.
    expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, { handle: JANE })).toEqual({ ok: true });
    expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, { handle: JANE })).toEqual({ ok: true });
    await vi.waitFor(() => expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: expect.any(String) }), { timeout: RUN_TIMEOUT_MS, interval: 50 });
    // Then exactly one text was queued and sent.
    expect(await outboxRows()).toHaveLength(1);
    expect(osascriptCalls(messages)).toHaveLength(1);

    // When the owner runs it again with no handle: the remembered handle is offered back, but nothing is sent to it.
    const again = await runFromPanel(stand, {});
    expect(again).toMatchObject({ handle: JANE, testSend: null });
    expect(stepOf(again, 'send').status).toBe('skipped');
    expect(await outboxRows()).toHaveLength(1);
    expect(osascriptCalls(messages)).toHaveLength(1);
  }),
);

test('the signed-out menu offers "Run Health Check…", which opens the popover on the Health Check panel @F027-TS004', () => {
  // Given the app signed out, with the popover's controller; when the owner chooses "Run Health Check…".
  const stand = popoverStandIn([healthCheckPanel(new HealthCheck(coreAt({ state: 'signedOut' }).core, QUICK))]);
  const intents: MenuIntents = { ...NO_INTENTS, openPopover: (panelId) => stand.controller.open(panelId) };
  clickMenuItem(menuFor({ state: 'signedOut' }, intents).items.find(({ label }) => label === HEALTH_CHECK_ITEM));
  stand.windows[0]?.ready();

  // Then the popover opens and its page is told to select the Health Check panel.
  expect(stand.windows).toHaveLength(1);
  expect(stand.windows[0]?.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([HEALTH_CHECK_PANEL_ID]);
});

test.each([
  { state: 'signed out', status: { state: 'signedOut' }, part: 'Sign-in', hint: /Sign In…/ },
  { state: 'signed out by the bridge', status: { state: 'signedOut', reason: 'bridgeEnded' }, part: 'Sign-in', hint: /bridge ended this sign-in.*Sign In…/ },
  { state: 'signing in', status: { state: 'signingIn' }, part: 'Sign-in', hint: /browser/ },
  { state: 'keychain locked', status: { state: 'keychainLocked' }, part: 'Keychain', hint: /Unlock Keychain…/ },
  { state: 'still starting', status: undefined, part: 'Sign-in', hint: /still starting/ },
] satisfies { state: string; status: AppStatus | undefined; part: string; hint: RegExp }[])(
  'while $state, a run fails sign-in naming $part, skips the link and the test send, still checks permissions and sends nothing @F027-TS004',
  async ({ status, part, hint }) => {
    const { core, calls } = coreAt(status);
    const stand = healthStand(new HealthCheck(core, QUICK));

    // When the owner runs the check with their handle.
    const after = await runFromPanel(stand, { handle: JANE });

    // Then sign-in failed naming the part to look at, with its hint.
    expect(stepOf(after, 'signIn')).toMatchObject({ status: 'failed', part, hint: expect.stringMatching(hint) });
    // And the link and every step from the test send on were skipped, while permissions were checked and passed.
    expect(stepRows(after).map(({ id, status: stepStatus }) => [id, stepStatus])).toEqual([
      ['signIn', 'failed'],
      ['link', 'skipped'],
      ['permissions', 'passed'],
      ...BRIDGE_STEPS.map((id) => [id, 'skipped']),
    ]);
    expect(stepOf(after, 'link').hint).toMatch(/sign-in/i);
    expect(after.outcome).toBe('failed');
    // And the bridge was never called: nothing was queued.
    expect(calls).toEqual([]);
  },
);

test.each([
  { state: 'the bridge unreachable', status: { state: 'bridgeUnreachable' }, part: 'Bridge (Cloud Function)', hint: /deployed/ },
  { state: 'the network down', status: { state: 'networkDown' }, part: 'Network', hint: /internet connection/ },
  { state: 'an older app', status: { state: 'apiMismatch', appVersion: 1, bridgeVersion: 2 }, part: 'App and bridge versions', hint: /Update the app/ },
  { state: 'an older bridge', status: { state: 'apiMismatch', appVersion: 2, bridgeVersion: 1 }, part: 'App and bridge versions', hint: /Redeploy the bridge/ },
] satisfies { state: string; status: AppStatus; part: string; hint: RegExp }[])('with $state, sign-in passes and the link fails naming $part @F027-TS005', async ({ status, part, hint }) => {
  const { core, calls } = coreAt(status);
  const stand = healthStand(new HealthCheck(core, QUICK));

  const after = await runFromPanel(stand, { handle: JANE });

  expect(stepOf(after, 'signIn')).toMatchObject({ status: 'passed', part: null, hint: null });
  expect(stepOf(after, 'link')).toMatchObject({ status: 'failed', part, hint: expect.stringMatching(hint) });
  expect(stepOf(after, 'send')).toMatchObject({ status: 'skipped', part: 'Live link' });
  expect(after.outcome).toBe('failed');
  expect(calls).toEqual([]);
});

test.each([
  { missing: 'Accessibility', permissions: macPermissions(['accessibility']), hint: /Accessibility/ },
  { missing: 'Full Disk Access', permissions: macPermissions(['fullDiskAccess']), hint: /Full Disk Access/ },
  { missing: 'every permission (an inert check)', permissions: null, hint: /couldn’t be checked/ },
] satisfies { missing: string; permissions: PermissionCheckOptions | null; hint: RegExp }[])(
  'with $missing not allowed, the permissions step fails naming macOS permissions, and the run goes on @F027-TS006',
  async ({ permissions, hint }) => {
    const { core } = coreAt(LINKED, permissions);
    const stand = healthStand(new HealthCheck(core, QUICK));

    const after = await runFromPanel(stand, {});

    expect(stepOf(after, 'permissions')).toMatchObject({ status: 'failed', part: 'macOS permissions', hint: expect.stringMatching(hint) });
    expect(stepOf(after, 'permissions').hint).toMatch(/Permissions tab/);
    // And the steps after it still ran: the test send was skipped for want of a handle, not for the permissions.
    expect(stepRows(after).slice(0, 4).map(({ status }) => status)).toEqual(['passed', 'passed', 'failed', 'skipped']);
    expect(stepOf(after, 'send').hint).toMatch(/phone number or email/);
    expect(after.outcome).toBe('failed');
  },
);

test('with every send paused, the test send is skipped with the Pause All Sends hint and nothing is queued @F027-TS007', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    // Given every send is paused.
    resumeWhenFinished();
    await launched.app.sendPause.set(true);
    const stand = healthStand(new HealthCheck(launched.app, QUICK));
    expect(healthSnapshot(stand).paused).toBe(true);

    // When the owner runs the check with their handle.
    const after = await runFromPanel(stand, { handle: JANE });

    // Then the test send was skipped naming the send pause, and every step after it skipped.
    expect(stepOf(after, 'send')).toMatchObject({ status: 'skipped', part: 'Send pause', hint: expect.stringMatching(/Pause All Sends/) });
    for (const id of BRIDGE_STEPS.slice(1)) expect(stepOf(after, id).status).toBe('skipped');
    expect(after).toMatchObject({ outcome: 'incomplete', paused: true, testSend: null });
    // And nothing was queued or sent.
    expect(await outboxRows()).toEqual([]);
    expect(osascriptCalls(messages)).toEqual([]);
  }),
);

test('when Messages fails the send, the test send fails naming Messages on this Mac and leaves no request open @F027-TS008', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    messages.behavior = 'fails';
    const stand = healthStand(new HealthCheck(launched.app, { ...QUICK, sentTimeoutMs: SHORT_MS }));

    // When Messages fails the send, so the request waits to retry past the (shortened) timeout.
    const timedOut = await runFromPanel(stand, { handle: JANE });
    // Then the test send failed naming Messages on this Mac, and the steps needing it were skipped.
    expect(stepOf(timedOut, 'send')).toMatchObject({ status: 'failed', part: 'Messages on this Mac', hint: expect.stringMatching(/in time/) });
    for (const id of BRIDGE_STEPS.slice(1)) expect(stepOf(timedOut, id).status).toBe('skipped');
    // And the request it queued was cancelled, so it never goes out later.
    expect(await outboxRows()).toMatchObject([{ status: 'cancelled' }]);

    // When the bridge allows one attempt only, so the request fails at once.
    await clearOutbox();
    await useSendSettings({ maxAttempts: 1, imessageAttemptsBeforeSms: 1, backoffBaseSeconds: 1, backoffMaxSeconds: 1 });
    const failed = await runFromPanel(stand, { handle: JANE });
    // Then the test send failed naming Messages on this Mac, its hint naming the reason and History.
    expect(stepOf(failed, 'send')).toMatchObject({ status: 'failed', part: 'Messages on this Mac', hint: expect.stringMatching(/History/) });
    expect(failed.outcome).toBe('failed');
    expect(await outboxRows()).toMatchObject([{ status: 'failed' }]);

    // When Messages takes the send but no row confirms it, so the request ends unconfirmed.
    await clearOutbox();
    messages.behavior = 'writesNothing';
    const unconfirmed = await runFromPanel(stand, { handle: JANE });
    // Then the test send failed, its hint saying the text may have been sent and to check Messages.
    expect(stepOf(unconfirmed, 'send')).toMatchObject({ status: 'failed', part: 'Messages on this Mac', hint: expect.stringMatching(/may have been sent.*check Messages/) });
    expect(await outboxRows()).toMatchObject([{ status: 'unconfirmed' }]);
  }),
);

test('a create whose answer is lost after the bridge stored it fails the test send naming the live link, and the request ends cancelled, never sent @F027-TS008', { timeout: RUN_TIMEOUT_MS }, async () => {
  // A fetch stand-in that forwards each outbox.create and then loses its answer, and refuses the sender's claims, so
  // only the check can end the stored request (it would otherwise stay queued, to go out later).
  const fetchThrough: FetchLike = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/outbox.claim')) return new Response('unavailable', { status: 503 });
    if (!path.endsWith('/outbox.create')) return fetch(url, init);
    await fetch(url, init);
    throw new TypeError('fetch failed');
  };
  await withHealthApp(
    async ({ launched, messages }) => {
      // When the owner runs the check with their handle, and the bridge stores the request but its answer is lost.
      const after = await runFromPanel(healthStand(new HealthCheck(launched.app, QUICK)), { handle: JANE });

      // Then the test send failed naming the live link, and every step needing it was skipped for the same reason.
      expect(stepOf(after, 'send')).toMatchObject({ status: 'failed', part: 'Live link' });
      for (const id of BRIDGE_STEPS.slice(1)) expect(stepOf(after, id)).toMatchObject({ status: 'skipped', part: 'Live link' });
      // And the stored request was cancelled, and Messages was never asked to send.
      expect(await outboxRows()).toMatchObject([{ to: JANE, status: 'cancelled' }]);
      expect(osascriptCalls(messages)).toEqual([]);
    },
    { fetch: fetchThrough },
  );
});

test.each([
  { handle: 'a handle the bridge refuses (too long for any client)', to: 'x'.repeat(1_001), stored: [] },
  { handle: 'a handle that is no phone number or email', to: 'not a handle', stored: [{ status: 'failed' }] },
])('with $handle, the test send fails naming Recipient and nothing is sent @F027-TS008', { timeout: RUN_TIMEOUT_MS }, ({ to, stored }) =>
  withHealthApp(async ({ launched, messages }) => {
    // When the check runs with that handle (straight to the check: the panel refuses one over MAX_HANDLE_LENGTH).
    const check = new HealthCheck(launched.app, QUICK);
    await check.run(to);

    // Then the test send failed naming Recipient with its hint, and the steps needing it were skipped.
    expect(check.view.steps.find(({ id }) => id === 'send')).toMatchObject({ status: 'failed', part: 'Recipient', hint: expect.stringMatching(/phone number or email you control/) });
    for (const id of BRIDGE_STEPS.slice(1)) expect(check.view.steps.find((step) => step.id === id)?.status).toBe('skipped');
    // And no request was left to go out (none stored, or one failed at once), and Messages was never asked to send.
    expect(await outboxRows()).toMatchObject(stored);
    expect(osascriptCalls(messages)).toEqual([]);
  }),
);

test('a sent text that never reaches the cloud copy fails the cloud copy step; one search never finds fails the search step @F027-TS009', { timeout: 2 * RUN_TIMEOUT_MS }, async () => {
  // A fetch stand-in that, while asked to, refuses the sync's pushes, or answers every message search with no hits.
  const bridge = { refusePushes: false, emptySearches: false };
  const fetchThrough: FetchLike = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (bridge.refusePushes && path.endsWith('/sync.pushMessages')) return new Response('unavailable', { status: 503 });
    if (bridge.emptySearches && path.endsWith('/read.searchMessages')) return Response.json({ result: { data: { messages: [] } } });
    return fetch(url, init);
  };
  await withHealthApp(
    async ({ launched }) => {
      // When the sync's pushes are refused through a run whose cloud copy step waits a short while.
      bridge.refusePushes = true;
      const unsynced = await runFromPanel(healthStand(new HealthCheck(launched.app, { ...QUICK, cloudCopyTimeoutMs: SHORT_MS, deliveredTimeoutMs: SHORT_MS })), { handle: JANE });
      bridge.refusePushes = false;
      // Then the test send passed, the cloud copy step failed naming message sync, and search was skipped.
      expect(stepOf(unsynced, 'send').status).toBe('passed');
      expect(stepOf(unsynced, 'cloudCopy')).toMatchObject({ status: 'failed', part: 'Message sync', hint: expect.stringMatching(/cloud copy/) });
      expect(stepOf(unsynced, 'search').status).toBe('skipped');

      // When every message search answers no hits through a run whose search step waits a short while.
      bridge.emptySearches = true;
      const unfound = await runFromPanel(healthStand(new HealthCheck(launched.app, { ...QUICK, searchTimeoutMs: SHORT_MS, deliveredTimeoutMs: SHORT_MS })), { handle: JANE });
      // Then the cloud copy step passed, and the search step failed naming Search.
      expect(stepOf(unfound, 'cloudCopy').status).toBe('passed');
      expect(stepOf(unfound, 'search')).toMatchObject({ status: 'failed', part: 'Search', hint: expect.stringMatching(/indexes/) });
    },
    { fetch: fetchThrough },
  );
});

test('with no delivery receipt within the timeout, the delivered step fails naming Delivery while the rest passed @F027-TS010', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched }) => {
    const stand = healthStand(new HealthCheck(launched.app, { ...QUICK, deliveredTimeoutMs: SHORT_MS }));

    const after = await runFromPanel(stand, { handle: JANE });

    expect(stepRows(after).slice(0, 6).map(({ status }) => status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed', 'passed']);
    expect(stepOf(after, 'delivered')).toMatchObject({ status: 'failed', part: 'Delivery', hint: expect.stringMatching(/delivery receipt/) });
    expect(after.outcome).toBe('failed');
  }),
);
