// One confirmation alert at a time (F004, shared with F007's rebuild alert), lifted out of connected-apps-section.ts so
// the revoke alerts and the rebuild alert share it: a click that would show an alert while another is open is ignored,
// and an alert that must be shown (a failed revoke's) waits until the open one has closed.
import type { AppOptions } from './app-options.js';
import type { ConfirmAlert } from './menu.js';

export class AlertGate {
  // The alert that is open, if any.
  private openAlert: Promise<number> | undefined;

  constructor(private readonly confirm: AppOptions['confirm']) {}

  /**
   * Shows this alert and resolves with the index of the button chosen; while another alert is open, shows nothing and
   * resolves undefined.
   */
  async show(alert: ConfirmAlert): Promise<number | undefined> {
    return this.openAlert === undefined ? this.showOpen(alert) : undefined;
  }

  /** Shows this alert once no other alert is open, and resolves with the index of the button chosen. */
  async showWhenClosed(alert: ConfirmAlert): Promise<number> {
    while (this.openAlert !== undefined) await this.openAlert.catch(() => undefined);
    return this.showOpen(alert);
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
