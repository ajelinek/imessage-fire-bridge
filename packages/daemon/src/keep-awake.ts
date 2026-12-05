// Keep-awake (F025; D02): while the owner's keepAwakeWhileSending setting is on, the app is linked and sends are pending
// (the open send requests the link holds), the Mac is kept from sleeping by one power assertion, released as soon as any
// of the three ends. No Electron here, as popover-window.ts has none: main.ts gives it powerSaveBlocker
// ('prevent-app-suspension'), tests a stand-in. It looks again on every outbox change, status change and setting change;
// off until the settings say otherwise (the Settings panel sets it from the bridge's settings once linked). Its only log
// lines say it held or released the assertion, with no recipient or text.
import type { BridgeApp } from './app.js';
import type { Logger } from './logger.js';

/** A power blocker, as Electron's powerSaveBlocker is: start answers the assertion's id, stop releases it. */
export type PowerBlocker = { start(): number; stop(id: number): void };
export type KeepAwakeOptions = {
  core: Pick<BridgeApp, 'status' | 'openSendRequests' | 'onStatus' | 'onOutboxChange'>;
  blocker: PowerBlocker;
  logger?: Pick<Logger, 'info'>;
};

export class KeepAwake {
  private enabled = false;
  // The assertion held, by its id; undefined while none is.
  private held: number | undefined;

  constructor(private readonly options: KeepAwakeOptions) {
    options.core.onStatus(() => this.update());
    options.core.onOutboxChange(() => this.update());
  }

  /** Turns keep-awake on or off (the owner's setting, as the bridge holds it). */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.update();
  }

  // Holds the one assertion while on, linked and with sends pending; releases it otherwise.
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
