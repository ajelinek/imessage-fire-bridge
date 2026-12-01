// The menu's Connected Apps section while linked, split from app.ts: the list's view (loading, loaded or failed), the
// fetches that fill it (F004), and the revoke of one app with its confirmation and failure alerts. BridgeApp makes one
// and tells it when the app becomes Linked or leaves it; what it reads of the app comes in through its options.
import type { AppOptions } from './app-options.js';
import { isExpiredSession } from './app-status.js';
import { failedView, fetchConnectedApps, revokeConnectedApp, type ConnectedApp, type ConnectedAppsView } from './connected-apps.js';
import { BridgeRefusalError, type BridgeCallOptions } from './link.js';
import { failureLine } from './logger.js';
import { revokeAlert, revokeFailedAlert, type ConfirmAlert } from './menu.js';

export type ConnectedAppsSectionOptions = Pick<AppOptions, 'logger' | 'confirm' | 'isOnline' | 'connectedAppsGapMs'> & {
  /** Makes a bridge call with this access token, renewing an expired session as the app's other bridge calls do. */
  call: <T>(accessToken: string, request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
  /** The access token the app keeps while linked, or undefined. */
  accessToken: () => string | undefined;
  /** Whether the app still runs and is linked. */
  isLinked: () => boolean;
  /** Signs the app out as when the bridge ends its sign-in, after this Mac's own registration was revoked. */
  endRevokedSignIn: () => Promise<void>;
};
type ConnectedAppsListener = (view: ConnectedAppsView) => void;
/** Why the bridge's revoke call failed (the error it threw). */
type RevokeFailure = { error: unknown };

// A bridge-session refresh or a menu open refetches the connected apps only this long after the last fetch started
// (F004): so the emulator's 5 s tokens do not fetch every 2.5 s.
const CONNECTED_APPS_GAP_MS = 60 * 1_000;
// The HTTP status with which the bridge answers a revoke of an id it holds no registration under.
const NOT_FOUND_STATUS = 404;

export class ConnectedAppsSection {
  private readonly listeners = new Set<ConnectedAppsListener>();
  // The connected-apps view, and how many list fetches have started (only the newest one's result is shown), how many
  // have not settled yet, and when the last one started.
  private current: ConnectedAppsView | undefined;
  private fetches = 0;
  private inFlight = 0;
  private startedAtMs = Number.NEGATIVE_INFINITY;
  // The ids of the connected apps being revoked, kept apart from the fetched view so a fetch landing meanwhile keeps
  // them, and the revoke's alert that is open, if any (only one at a time).
  private readonly revokingIds = new Set<string>();
  private openAlert: Promise<number> | undefined;

  constructor(private readonly options: ConnectedAppsSectionOptions) {}

  /** What the menu's Connected Apps section shows while linked; undefined while not linked. */
  get view(): ConnectedAppsView | undefined {
    return this.current;
  }

  /** The ids of the connected apps whose revoke is in flight; the menu shows their rows as revoking. */
  get revoking(): ReadonlySet<string> {
    return this.revokingIds;
  }

  /**
   * Each change to the connected-apps view while linked (a fetch's result, or a revoke starting or ending); a status
   * change publishes the rest.
   */
  onChange(listener: ConnectedAppsListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Becoming Linked (the first link, or a relink) shows the list loading, before it is fetched. */
  showLoading(): void {
    this.current = { kind: 'loading' };
  }

  /** Leaving Linked drops the view. */
  clear(): void {
    this.current = undefined;
  }

  /**
   * The menu opened (and, from the app's bridge-session refresh, one succeeded): while linked, fetches the connected
   * apps again, unless a fetch is in flight or the last one started less than the least gap ago.
   */
  refresh(): void {
    const { connectedAppsGapMs = CONNECTED_APPS_GAP_MS } = this.options;
    if (this.inFlight > 0 || Date.now() - this.startedAtMs < connectedAppsGapMs) return;
    this.load();
  }

  /**
   * The owner chose "Revoke…" on a connected app's row: asks to confirm (a click while an alert is open is ignored),
   * and on Revoke revokes it on the bridge. A revoke that failed is not tried again: once the row is back and the list
   * is being fetched again, an alert says the app is still connected and why (offline, or the bridge didn't answer),
   * once any other open alert has closed.
   */
  async revoke(app: ConnectedApp): Promise<void> {
    const alert = revokeAlert(app);
    const chosen = await this.showAlert(alert);
    const accessToken = this.options.accessToken();
    if (chosen !== alert.defaultId || accessToken === undefined) return;
    const failure = await this.revokeOnBridge(app, accessToken);
    // A revoke refused for an expired session whose renewal then left Linked ends as that renewal did (F003): no alert.
    if (failure === undefined || (isExpiredSession(failure.error) && this.options.accessToken() === undefined)) return;
    // Offline is read now, when the revoke has failed; a Mac with no isOnline counts as online.
    await this.showAlertWhenClosed(revokeFailedAlert(app, this.options.isOnline?.() === false));
  }

  /**
   * Fetches the list while linked (the access token is kept only then). A failure is logged (the refusal's HTTP status
   * or both API versions, never the token) and shown in the menu.
   */
  load(): void {
    const { logger, call } = this.options;
    const accessToken = this.options.accessToken();
    if (accessToken === undefined) return;
    const fetchNumber = ++this.fetches;
    this.inFlight++;
    this.startedAtMs = Date.now();
    void call(accessToken, fetchConnectedApps)
      .then(
        (apps) => this.show(fetchNumber, { kind: 'loaded', apps }),
        (error: unknown) => {
          logger.error(failureLine('loading the connected apps', error));
          this.show(fetchNumber, failedView(this.current));
        },
      )
      .finally(() => this.inFlight--);
  }

  // Only the newest fetch's result is shown, and only while the app still runs and is linked.
  private show(fetchNumber: number, view: ConnectedAppsView): void {
    if (fetchNumber !== this.fetches || !this.options.isLinked()) return;
    this.current = view;
    this.publish();
  }

  // A revoked app leaves the list shown at once, before the list is fetched again.
  private drop(id: string): void {
    const view = this.current;
    if (view?.kind === 'loaded') this.current = { ...view, apps: view.apps.filter((app) => app.id !== id) };
  }

  // While linked only: with no view, the status change that dropped it has published already.
  private publish(): void {
    const view = this.current;
    if (view === undefined) return;
    for (const listener of this.listeners) listener(view);
  }

  // Shows this alert and resolves with the index of the button the owner chose; while another alert is open, shows
  // nothing and resolves undefined (one alert at a time).
  private async showAlert(alert: ConfirmAlert): Promise<number | undefined> {
    return this.openAlert === undefined ? this.showOpenAlert(alert) : undefined;
  }

  // Shows this alert once no other alert is open (one alert at a time), and resolves with the button the owner chose.
  private async showAlertWhenClosed(alert: ConfirmAlert): Promise<number> {
    while (this.openAlert !== undefined) await this.openAlert.catch(() => undefined);
    return this.showOpenAlert(alert);
  }

  private async showOpenAlert(alert: ConfirmAlert): Promise<number> {
    const shown = this.options.confirm(alert);
    this.openAlert = shown;
    try {
      return await shown;
    } finally {
      this.openAlert = undefined;
    }
  }

  // Revokes the app on the bridge while its row shows as revoking, and resolves to its failure, if any. Success
  // drops the row, or for this Mac's own row signs the app out as when the bridge ends its sign-in; a failure is logged
  // (never the token). Either way the row stops revoking and, while still linked, the list is fetched again.
  private async revokeOnBridge(app: ConnectedApp, accessToken: string): Promise<RevokeFailure | undefined> {
    this.revokingIds.add(app.id);
    this.publish();
    try {
      const failure = await this.revokedOnBridge(app, accessToken);
      if (failure === undefined && app.isThisCaller) await this.options.endRevokedSignIn();
      else if (failure === undefined) this.drop(app.id);
      return failure;
    } finally {
      this.revokingIds.delete(app.id);
      this.publish();
      this.load();
    }
  }

  // Only the bridge's revoke call (made again once if the session had expired) can fail the revoke; a failure is
  // logged. A bridge that holds no registration under this id (404) has none to revoke: the app is gone either way.
  private async revokedOnBridge(app: ConnectedApp, accessToken: string): Promise<RevokeFailure | undefined> {
    try {
      await this.options.call(accessToken, (call) => revokeConnectedApp(call, app.id));
      return undefined;
    } catch (error) {
      if (error instanceof BridgeRefusalError && error.status === NOT_FOUND_STATUS) return undefined;
      this.options.logger.error(failureLine('revoking a connected app', error));
      return { error };
    }
  }
}
