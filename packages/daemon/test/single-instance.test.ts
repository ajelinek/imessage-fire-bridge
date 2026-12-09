// One copy of the app per Mac: a second launch (a double-click on the .app while the LaunchAgent runs it) quits
// before it starts anything, so it never reads the Keychain or the outbox, and the copy already running shows its
// menu. main.ts runs the app through runSingleInstance with Electron's single-instance lock.
import { expect, test } from 'vitest';
import { runSingleInstance, type SingleInstanceHost } from '../src/single-instance.js';

function host(lockGranted: boolean): SingleInstanceHost & { quits: number; secondInstance?: () => void } {
  const fake: SingleInstanceHost & { quits: number; secondInstance?: () => void } = {
    quits: 0,
    requestLock: () => lockGranted,
    onSecondInstance: (listener) => {
      fake.secondInstance = listener;
    },
    quit: () => {
      fake.quits += 1;
    },
  };
  return fake;
}

test('the first copy of the app starts, and a later launch shows its menu instead of starting a second copy', () => {
  const first = host(true);
  const started: string[] = [];
  expect(runSingleInstance(first, { start: () => started.push('start'), showRunning: () => started.push('menu') })).toBe(true);
  expect(started).toEqual(['start']);
  expect(first.quits).toBe(0);

  // When the owner launches the app again while it runs.
  first.secondInstance?.();

  // Then the running copy shows its menu, and nothing starts again.
  expect(started).toEqual(['start', 'menu']);
});

test('a second copy of the app quits at once and starts nothing', () => {
  const second = host(false);
  const started: string[] = [];
  expect(runSingleInstance(second, { start: () => started.push('start'), showRunning: () => started.push('menu') })).toBe(false);
  expect(started).toEqual([]);
  expect(second.quits).toBe(1);
  expect(second.secondInstance).toBeUndefined();
});
