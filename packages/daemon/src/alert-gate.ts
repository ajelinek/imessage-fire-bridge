// Shows one confirmation alert at a time: a click that would open a second alert is ignored.
import type { AppOptions } from './app-options.js';
import type { ConfirmAlert } from './menu.js';

export class AlertGate {
  private openAlert: Promise<number> | undefined;

  constructor(private readonly confirm: AppOptions['confirm']) {}

  /** Resolves with the chosen button index, or undefined (showing nothing) while another alert is open. */
  async show(alert: ConfirmAlert): Promise<number | undefined> {
    return this.openAlert === undefined ? this.showOpen(alert) : undefined;
  }

  private async showOpen(alert: ConfirmAlert): Promise<number> {
    const shown = this.confirm(alert);
    this.openAlert = shown;
    try {
      return await shown;
    } finally {
      this.openAlert = undefined;
    }
  }
}
