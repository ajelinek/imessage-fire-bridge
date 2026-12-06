// One confirmation alert at a time (F007's rebuild alert): a click that would show an alert while another is open is
// ignored.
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
