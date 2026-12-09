// One copy of the app per Mac. Two copies would each read the outbox and could send the same text twice, so a later
// launch (a double-click on the .app while the LaunchAgent runs it) quits before it starts anything, and the copy
// already running shows its menu instead.

/** What runSingleInstance needs from Electron's app (main.ts passes the real lock, event and quit). */
export type SingleInstanceHost = {
  requestLock(): boolean;
  onSecondInstance(listener: () => void): void;
  quit(): void;
};

/**
 * Runs `start` only in the first copy, and `showRunning` there each time the app is launched again. A later copy
 * quits with exit code 0, which the LaunchAgent's KeepAlive (SuccessfulExit false) leaves quit. Returns whether this
 * copy started.
 */
export function runSingleInstance(host: SingleInstanceHost, { start, showRunning }: { start: () => void; showRunning: () => void }): boolean {
  if (!host.requestLock()) {
    host.quit();
    return false;
  }
  host.onSecondInstance(showRunning);
  start();
  return true;
}
