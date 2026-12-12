// F027: the health check (health-check.ts) and its popover panel (health-check-panel.ts): one fixed test text to an
// owner-typed handle, followed through the outbox. Runs that send use the emulator bridge, a fixture Mac and the Messages
// stand-in (send-support.ts); refusals run on a core stand-in whose callBridge records and refuses every call.
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import { MAX_HANDLE_LENGTH } from '../../function/src/api-contract.js';
import { clearOutbox, outboxDocuments } from '../../function/test/support.js';
import type { AppStatus } from '../src/app-status.js';
import { HEALTH_CHECK_CHANNELS, HEALTH_CHECK_PANEL_ID, healthCheckPanel, type HealthCheckSnapshot } from '../src/health-check-panel.js';
import { HEALTH_CHECK_TEXT, HealthCheck, type HealthCheckCore, type HealthCheckOptions } from '../src/health-check.js';
import { menuFor, type MenuIntents } from '../src/menu.js';
import { isOneTimeCode } from '../src/one-time-code.js';
import { INTENT_REFUSED, POPOVER_SELECT_CHANNEL } from '../src/popover-window.js';
import { latestSnapshot, openedPopover, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { osascriptCalls, sendArgs, useSendSettings, withSendingApp, type Sending } from './send-support.js';
import { chooseFromMenu, clickMenuItem, HEALTH_CHECK_ITEM, JANE, linkOwner, NO_INTENTS, withLaunchedApp } from './support.js';

// A run's poll and timeout, shortened from 2 s and 3 min (long enough to see a text sent, not to wait out a missing
// receipt); and the shorter timeout a run that is to time out before the send waits.
const QUICK: HealthCheckOptions = { pollMs: 100, timeoutMs: 15_000 };
const SHORT: HealthCheckOptions = { pollMs: 100, timeoutMs: 2_500 };
const RUN_TIMEOUT_MS = 90_000;
const LINKED: AppStatus = { state: 'linked', host: 'bridge.example' };
type OutboxRow = { to: unknown; text: unknown; status: unknown };

/** Runs the body on the linked sending app, the outbox empty before and after. */
async function withHealthApp(body: (sending: Sending) => Promise<void>, options: { fetch?: FetchLike } = {}): Promise<void> {
  await clearOutbox();
  onTestFinished(() => clearOutbox());
  await withSendingApp(body, options);
}

function healthStand(check: HealthCheck): PopoverStandIn {
  return openedPopover([healthCheckPanel(check)]);
}

function healthSnapshot(stand: PopoverStandIn): HealthCheckSnapshot {
  const snapshot = latestSnapshot(stand, HEALTH_CHECK_CHANNELS.snapshot) as HealthCheckSnapshot | undefined;
  if (snapshot === undefined) throw new Error('the panel published no snapshot');
  return snapshot;
}

/** The run intent with this input, answered once the run has started; resolves with the snapshot once it has finished. */
async function runFromPanel(stand: PopoverStandIn, input: unknown): Promise<HealthCheckSnapshot> {
  expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, input)).toEqual({ ok: true });
  await vi.waitFor(() => expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: expect.any(String) }), { timeout: RUN_TIMEOUT_MS, interval: 50 });
  return healthSnapshot(stand);
}

/** Every request in the bridge's outbox: its recipient, text and status. */
async function outboxRows(): Promise<OutboxRow[]> {
  return (await outboxDocuments()).map(({ fields = {} }) => {
    const read = (name: string) => (fields[name] as Record<string, unknown> | undefined)?.['stringValue'];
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

/** A core stand-in at this status and pause, whose callBridge records and refuses each call. */
function coreAt(status: AppStatus | undefined, paused?: boolean): { core: HealthCheckCore; calls: unknown[] } {
  const calls: unknown[] = [];
  const callBridge = <T>(request: unknown): Promise<T> => {
    calls.push(request);
    return Promise.reject(new Error('not linked'));
  };
  const permissions = { check: () => Promise.resolve(), noFullDiskAccess: false };
  return { core: { status, sendPause: { paused }, permissions, callBridge }, calls };
}

test('a run to an owner-typed handle sends the one fixed test text and passes once it is delivered @F027-TS001 @happyPath', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async (sending) => {
    const { launched, messages } = sending;
    const stand = healthStand(new HealthCheck(launched.app, QUICK));
    // Before any run the panel shows the exact text a run sends, and nothing else yet.
    expect(healthSnapshot(stand)).toEqual({ state: 'loaded', running: false, handle: null, text: HEALTH_CHECK_TEXT, status: null, outcome: null, message: null });
    expect(isOneTimeCode({ senderHandle: null, text: HEALTH_CHECK_TEXT })).toBe(false);

    const delivered = deliverOnceSent(sending);
    const after = await runFromPanel(stand, { handle: ` ${JANE} ` });
    await delivered;

    expect(after).toMatchObject({ outcome: 'passed', status: 'delivered', handle: JANE, message: expect.any(String) });
    expect(await outboxRows()).toEqual([{ to: JANE, text: HEALTH_CHECK_TEXT, status: 'delivered' }]);
    expect(sendArgs(messages).map(([text]) => text)).toEqual([HEALTH_CHECK_TEXT]);
    // Nothing logged the handle or the text.
    expect(launched.logs.filter((line) => line.includes(JANE) || line.includes(HEALTH_CHECK_TEXT))).toEqual([]);
  }),
);

test.each([
  { refusal: 'a blank handle', status: LINKED, paused: false, handle: '   ', message: /phone number or email/ },
  { refusal: 'no handle', status: LINKED, paused: false, handle: undefined, message: /phone number or email/ },
  { refusal: 'not linked', status: { state: 'signedOut' }, paused: undefined, handle: JANE, message: /sign in/i },
  { refusal: 'still starting', status: undefined, paused: undefined, handle: JANE, message: /sign in/i },
  { refusal: 'sends paused', status: LINKED, paused: true, handle: JANE, message: /paused/i },
] satisfies { refusal: string; status: AppStatus | undefined; paused: boolean | undefined; handle: string | undefined; message: RegExp }[])(
  'with $refusal, a run ends at once refused and calls the bridge for nothing @F027-TS002',
  async ({ status, paused, handle, message }) => {
    const { core, calls } = coreAt(status, paused);
    const stand = healthStand(new HealthCheck(core, QUICK));

    const after = await runFromPanel(stand, handle === undefined ? {} : { handle });

    expect(after).toMatchObject({ outcome: 'refused', status: null, message: expect.stringMatching(message) });
    expect(calls).toEqual([]);
  },
);

test('with Full Disk Access off, a run checks permissions, ends at once refused naming the fix, and calls the bridge for nothing', async () => {
  const { core, calls } = coreAt(LINKED, false);
  const checks: unknown[] = [];
  const permissions = { check: () => Promise.resolve(void checks.push('check')), noFullDiskAccess: true };
  const stand = healthStand(new HealthCheck({ ...core, permissions }, QUICK));

  const after = await runFromPanel(stand, { handle: JANE });

  expect(after).toMatchObject({ outcome: 'refused', status: null, message: expect.stringMatching(/Full Disk Access.*System Settings/) });
  expect([checks, calls]).toEqual([['check'], []]);
});

test('opening the panel, a snapshot replay, the menu item and the app linking never run a check @F027-TS003', { timeout: RUN_TIMEOUT_MS }, async () => {
  await clearOutbox();
  await withLaunchedApp(async (launched) => {
    const check = new HealthCheck(launched.app, QUICK);
    const stand = popoverStandIn([healthCheckPanel(check)]);
    stand.controller.open();
    stand.windows[0]?.ready();
    await linkOwner(launched);
    stand.windows[0]?.ready();
    await chooseFromMenu(launched.app, HEALTH_CHECK_ITEM, undefined, stand.controller);
    stand.windows[0]?.ready();
    await delay(500);

    expect(stand.windows[0]?.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([HEALTH_CHECK_PANEL_ID]);
    expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: null });
    expect(await outboxRows()).toEqual([]);
  });
});

test('a malformed run intent is refused; a second run while one runs sends no second text; the remembered handle is never sent on its own @F027-TS003', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    const stand = healthStand(new HealthCheck(launched.app, QUICK));

    for (const input of [null, 'run', [], { handle: 42 }, { handle: ['+15551234567'] }, { handle: 'a'.repeat(MAX_HANDLE_LENGTH + 1) }, { handle: '+1555\n1234567' }, { handle: 'me@example.com\u0000' }]) {
      expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, input)).toEqual(INTENT_REFUSED);
    }
    expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: null });

    // Two runs asked for while the first runs: one text.
    expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, { handle: JANE })).toEqual({ ok: true });
    expect(healthSnapshot(stand).running).toBe(true);
    expect(await stand.intent(HEALTH_CHECK_CHANNELS.run, { handle: JANE })).toEqual({ ok: true });
    await vi.waitFor(() => expect(healthSnapshot(stand)).toMatchObject({ running: false, outcome: expect.any(String) }), { timeout: RUN_TIMEOUT_MS, interval: 50 });
    expect(await outboxRows()).toHaveLength(1);
    expect(osascriptCalls(messages)).toHaveLength(1);

    // A run with no handle offers the remembered one back but sends nothing.
    const again = await runFromPanel(stand, {});
    expect(again).toMatchObject({ handle: JANE, outcome: 'refused' });
    expect(await outboxRows()).toHaveLength(1);
  }),
);

test('the signed-out menu offers "Run Health Check…", which opens the popover on the Health Check panel @F027-TS004', () => {
  const stand = popoverStandIn([healthCheckPanel(new HealthCheck(coreAt({ state: 'signedOut' }).core, QUICK))]);
  const intents: MenuIntents = { ...NO_INTENTS, openPopover: (panelId) => stand.controller.open(panelId) };
  clickMenuItem(menuFor({ state: 'signedOut' }, intents).items.find(({ label }) => label === HEALTH_CHECK_ITEM));
  stand.windows[0]?.ready();

  expect(stand.windows).toHaveLength(1);
  expect(stand.windows[0]?.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([HEALTH_CHECK_PANEL_ID]);
});

test('a request that ends failed fails the run with its status, and nothing else is sent @F027-TS008', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    messages.behavior = 'fails';
    await useSendSettings({ maxAttempts: 1, imessageAttemptsBeforeSms: 1, backoffBaseSeconds: 1, backoffMaxSeconds: 1 });

    const after = await runFromPanel(healthStand(new HealthCheck(launched.app, QUICK)), { handle: JANE });

    expect(after).toMatchObject({ outcome: 'failed', status: 'failed', message: expect.stringMatching(/History/) });
    expect(await outboxRows()).toMatchObject([{ status: 'failed' }]);
  }),
);

test('a run that times out before the text is sent cancels the request, so it never goes out later @F027-TS008', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched, messages }) => {
    // Messages fails each attempt, so the request waits to retry past the short timeout.
    messages.behavior = 'fails';

    const after = await runFromPanel(healthStand(new HealthCheck(launched.app, SHORT)), { handle: JANE });

    expect(after).toMatchObject({ outcome: 'timedOut', status: expect.any(String), message: expect.stringMatching(/cancelled/) });
    expect(await outboxRows()).toMatchObject([{ to: JANE, status: 'cancelled' }]);
  }),
);

test('a create whose answer is lost after the bridge stored it fails the run, and the request ends cancelled, never sent @F027-TS008', { timeout: RUN_TIMEOUT_MS }, async () => {
  // Forwards each outbox.create and then loses its answer, and refuses the sender's claims.
  const fetchThrough: FetchLike = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/outbox.claim')) return new Response('unavailable', { status: 503 });
    if (!path.endsWith('/outbox.create')) return fetch(url, init);
    await fetch(url, init);
    throw new TypeError('fetch failed');
  };
  await withHealthApp(
    async ({ launched, messages }) => {
      const after = await runFromPanel(healthStand(new HealthCheck(launched.app, QUICK)), { handle: JANE });

      expect(after).toMatchObject({ outcome: 'failed', status: null });
      expect(await outboxRows()).toMatchObject([{ to: JANE, status: 'cancelled' }]);
      expect(osascriptCalls(messages)).toEqual([]);
    },
    { fetch: fetchThrough },
  );
});

test('a text sent but not delivered within the timeout ends showing sent, delivery not confirmed, and is not cancelled @F027-TS010', { timeout: RUN_TIMEOUT_MS }, () =>
  withHealthApp(async ({ launched }) => {
    const after = await runFromPanel(healthStand(new HealthCheck(launched.app, QUICK)), { handle: JANE });

    expect(after).toMatchObject({ outcome: 'timedOut', status: 'sent', message: expect.stringMatching(/not confirmed/) });
    expect(await outboxRows()).toMatchObject([{ status: 'sent' }]);
  }),
);
