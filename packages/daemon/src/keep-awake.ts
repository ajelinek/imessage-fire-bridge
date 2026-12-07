// Holds one power assertion while keep-awake is on, the app is linked and sends are pending; released as soon as any
// of the three ends. Electron-free (main passes powerSaveBlocker). Off until the bridge's settings turn it on.
// Logs only that it held or released the assertion.
import type { BridgeApp } from './app.js';
import type { Logger } from './logger.js';

/** Shaped like Electron's powerSaveBlocker: start returns the assertion's id. */
export type PowerBlocker = { start(): number; stop(id: number): void };
export type KeepAwakeOptions = {
  core: Pick<BridgeApp, 'status' | 'openSendRequests' | 'onStatus' | 'onOutboxChange'>;
  blocker: PowerBlocker;
  logger?: Pick<Logger, 'info'>;
};

export class KeepAwake {
  private enabled = false;
  // The held assertion's id, if any.
  private held: number | undefined;

  constructor(private readonly options: KeepAwakeOptions) {
    options.core.onStatus(() => this.update());
    options.core.onOutboxChange(() => this.update());
  }

  /** Mirrors the owner's keepAwakeWhileSending setting, as the bridge holds it. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.update();
  }

  private update(): void {
    const { core, blocker, logger } = this.options;
    const wanted = this.enabled && core.status?.state === 'linked' && core.openSendRequests.size > 0;
    if (wanted && this.held === undefined) {
      this.held = blocker.start();
      logger?.info('keep-awake: holding the Mac awake while sends are pending');
    } else if (!wanted && this.held !== undefined) {
      blocker.stop(this.held);
      this.held = undefined;
      logger?.info('keep-awake: released');
    }
  }
}
