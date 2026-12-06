// F025 TS009: keep-awake (keep-awake.ts) holds the Mac awake only while it is turned on, the app is linked and sends
// are pending, on a stand-in core (its status, open send requests and their changes) and a stand-in power blocker that
// records each start and stop, as main.ts gives it Electron's powerSaveBlocker. Off by default; one assertion at most,
// stopped exactly once when any of the three ends.
import { expect, test } from 'vitest';
import type { AppStatus } from '../src/app-status.js';
import { KeepAwake } from '../src/keep-awake.js';
import type { OutboxChange } from '../src/link.js';

const LINKED: AppStatus = { state: 'linked', host: 'bridge.example' };
const OFFLINE: AppStatus = { state: 'networkDown' };

/** A stand-in core: its status and open send requests, which the test changes as the app would, telling its listeners. */
function coreStandIn() {
  const statusListeners: ((status: AppStatus) => void)[] = [];
  const outboxListeners: ((change: OutboxChange) => void)[] = [];
  const core = {
    status: LINKED as AppStatus | undefined,
    openSendRequests: new Map<string, Record<string, unknown>>(),
    onStatus: (listener: (status: AppStatus) => void) => (statusListeners.push(listener), () => {}),
    onOutboxChange: (listener: (change: OutboxChange) => void) => (outboxListeners.push(listener), () => {}),
  };
  return {
    core,
    pending(id: string): void {
      core.openSendRequests.set(id, { status: 'scheduled' });
      outboxListeners.forEach((listener) => listener({ id, type: 'added', status: 'scheduled' }));
    },
    done(id: string): void {
      core.openSendRequests.delete(id);
      outboxListeners.forEach((listener) => listener({ id, type: 'removed', status: 'sent' }));
    },
    // A status change leaves the open send requests as they are, as an outage does (retryAfterOutage keeps the link).
    status(status: AppStatus): void {
      core.status = status;
      statusListeners.forEach((listener) => listener(status));
    },
  };
}

/** A stand-in power blocker: each call, in order, and the assertions held now. */
function blockerStandIn() {
  const calls: string[] = [];
  const held = new Set<number>();
  let next = 1;
  return {
    calls,
    held,
    blocker: {
      start: () => {
        const id = next++;
        held.add(id);
        calls.push(`start ${id}`);
        return id;
      },
      stop: (id: number) => {
        held.delete(id);
        calls.push(`stop ${id}`);
      },
    },
  };
}

test('keep-awake is off by default, and once on holds one assertion only while linked with sends pending @TS009 @happyPath', () => {
  const app = coreStandIn();
  const power = blockerStandIn();
  const keepAwake = new KeepAwake({ core: app.core, blocker: power.blocker });

  // Off by default: a pending send holds nothing.
  app.pending('a');
  expect(power.calls).toEqual([]);
  app.done('a');

  // Turned on with nothing pending: still nothing.
  keepAwake.setEnabled(true);
  expect(power.calls).toEqual([]);

  // A pending send starts one assertion; a second keeps that one.
  app.pending('a');
  app.pending('b');
  keepAwake.setEnabled(true);
  expect(power.calls).toEqual(['start 1']);

  // The last one done stops it, once.
  app.done('a');
  expect(power.calls).toEqual(['start 1']);
  app.done('b');
  expect(power.calls).toEqual(['start 1', 'stop 1']);
  expect(power.held.size).toBe(0);
});

test('keep-awake lets go when turned off or when the app leaves Linked, and holds again once all three are back @TS009', () => {
  const app = coreStandIn();
  const power = blockerStandIn();
  const keepAwake = new KeepAwake({ core: app.core, blocker: power.blocker });

  // Turned on while a send is pending, then off: one start, one stop.
  app.pending('a');
  keepAwake.setEnabled(true);
  keepAwake.setEnabled(false);
  keepAwake.setEnabled(false);
  expect(power.calls).toEqual(['start 1', 'stop 1']);

  // On again, then the app leaves Linked with the send still open: it lets go, once.
  keepAwake.setEnabled(true);
  app.status(OFFLINE);
  app.status(OFFLINE);
  expect(app.core.openSendRequests.has('a')).toBe(true);
  expect(power.calls).toEqual(['start 1', 'stop 1', 'start 2', 'stop 2']);

  // Linked again with that send still open: it holds again, and a second pending send keeps that one.
  app.status(LINKED);
  app.pending('b');
  expect(power.calls).toEqual(['start 1', 'stop 1', 'start 2', 'stop 2', 'start 3']);

  // And never two starts without a stop between them.
  const starts = power.calls.map((call) => call.startsWith('start'));
  expect(starts.some((started, index) => started && starts[index - 1] === true)).toBe(false);
  expect(power.held.size).toBe(1);
});
