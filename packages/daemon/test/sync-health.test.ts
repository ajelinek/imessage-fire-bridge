// F023 S1/Q2: the sync's health (sync-health.ts) on its own, with fake timers and no emulator: failing is raised at the
// mark counted from the start of a run's first failed pass, a confirmed pass clears it, stop clears its timer, and a
// sleep forgets the run: a pass already in flight when the Mac slept and failing after waking raises nothing, while the
// first failure of a pass begun after waking starts the count again.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { SyncHealth } from '../src/sync-health.js';

const THRESHOLD_MS = 1_000;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A health with the test threshold, counting its changes. */
function healthStandIn() {
  const changes = { count: 0 };
  const health = new SyncHealth({ errorAfterMs: THRESHOLD_MS, onChange: () => void changes.count++ });
  return { health, changes };
}

test('failing is raised at the mark counted from the first failed pass start', () => {
  const { health, changes } = healthStandIn();
  const startedAt = Date.now();
  vi.advanceTimersByTime(300);
  health.passEnded(false, startedAt);
  vi.advanceTimersByTime(THRESHOLD_MS - 300 - 1);
  expect(health.view.failing).toBe(false);
  expect(changes.count).toBe(0);
  vi.advanceTimersByTime(1);
  expect(health.view.failing).toBe(true);
  expect(changes.count).toBe(1);
});

test('a confirmed pass clears failing and records the last sync', () => {
  const { health, changes } = healthStandIn();
  health.passEnded(false, Date.now());
  vi.advanceTimersByTime(THRESHOLD_MS);
  expect(health.view.failing).toBe(true);
  health.passEnded(true, Date.now());
  expect(health.view).toEqual({ lastSyncedAt: Date.now(), failing: false });
  expect(changes.count).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

test('stop clears the timer, so failing is never raised', () => {
  const { health, changes } = healthStandIn();
  health.passEnded(false, Date.now());
  health.stop();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(THRESHOLD_MS * 2);
  expect(health.view.failing).toBe(false);
  expect(changes.count).toBe(0);
});

test('a pass in flight across a sleep that fails after waking raises nothing and starts no timer', () => {
  const { health, changes } = healthStandIn();
  const startedBeforeSleep = Date.now();
  vi.advanceTimersByTime(100);
  health.suspended();
  vi.advanceTimersByTime(THRESHOLD_MS * 5);
  health.passEnded(false, startedBeforeSleep);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(THRESHOLD_MS * 2);
  expect(health.view.failing).toBe(false);
  expect(changes.count).toBe(0);
});

test('the first failure of a pass begun after waking starts the count', () => {
  const { health } = healthStandIn();
  const startedBeforeSleep = Date.now();
  health.suspended();
  vi.advanceTimersByTime(THRESHOLD_MS * 5);
  health.passEnded(false, startedBeforeSleep);
  const startedAfterWaking = Date.now();
  vi.advanceTimersByTime(200);
  health.passEnded(false, startedAfterWaking);
  vi.advanceTimersByTime(THRESHOLD_MS - 200 - 1);
  expect(health.view.failing).toBe(false);
  vi.advanceTimersByTime(1);
  expect(health.view.failing).toBe(true);
});
