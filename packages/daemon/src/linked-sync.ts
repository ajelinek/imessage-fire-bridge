// The live message sync while linked (F005-F007), split from app.ts: BridgeApp starts it when it becomes Linked and
// stops it when it leaves. Each sync waits for the stop of every earlier one, so one pass runs at a time and the
// watermark it reads is the last one saved. Its push and wipe calls (trpc.ts) go through the app's sync call, which
// renews an expired session and holds at an API mismatch. Also the running sync's cloud-copy view, the owner's reset
// (confirmed in an alert through the app's one-alert gate), (F008) the captioning choice kept on this Mac, and (F023)
// the running sync's health, with a listener for each change and one more when a stop drops it.
import type { AlertGate } from './alert-gate.js';
import type { AppOptions } from './app-options.js';
import type { CloudCopyView } from './history-state.js';
import { CAPTIONING_OFF, CaptioningSetting } from './captioning-setting.js';
import type { BridgeCallOptions } from './link.js';
import { resetAlert, RESET_CHOSEN } from './menu.js';
import type { SyncHealthView } from './sync-health.js';
import { MessageSync, type MessageSyncOptions } from './sync.js';
import { bridgeTrpc } from './trpc.js';

export type LinkedSyncOptions = Pick<AppOptions, 'messageSync' | 'logger'> &
  Pick<MessageSyncOptions, 'bridgeUrl'> & {
    /** Makes a sync call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
    syncCall: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
    /** The app's alerts, one at a time. */
    alerts: AlertGate;
  };
type CloudCopyListener = (view: CloudCopyView) => void;

export class LinkedSync {
  /** The owner's captioning choice (F008; only with options.messageSync), read once from this Mac's file. */
  readonly captioning: CaptioningSetting | undefined;
  private readonly listeners = new Set<CloudCopyListener>();
  private readonly healthListeners = new Set<() => void>();
  // The sync running (only with options.messageSync), and the stop of every earlier one.
  private sync: MessageSync | undefined;
  private stopped: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: LinkedSyncOptions) {
    const { messageSync } = options;
    if (messageSync !== undefined) this.captioning = new CaptioningSetting({ userDataDir: messageSync.userDataDir });
  }

  /** What the menu's cloud-copy line shows: the running sync's view; undefined until its state is known or while none runs. */
  get cloudCopy(): CloudCopyView | undefined {
    return this.sync?.cloudCopy;
  }

  /** Each change to the cloud-copy view of the sync running. */
  onChange(listener: CloudCopyListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The running sync's health (F023); undefined while none runs. */
  get health(): SyncHealthView | undefined {
    return this.sync?.health;
  }

  /** Each change to the running sync's health, and its sync stopping (F023). */
  onHealth(listener: () => void): () => void {
    this.healthListeners.add(listener);
    return () => this.healthListeners.delete(listener);
  }

  /** Starts a sync, once every earlier one has stopped (unless it is stopped meanwhile); nothing while one runs. */
  start(): void {
    const { messageSync, logger, bridgeUrl, syncCall } = this.options;
    if (messageSync === undefined || this.sync !== undefined) return;
    const sync: MessageSync = new MessageSync({
      ...messageSync,
      bridgeUrl,
      logger,
      captioning: () => this.captioning?.choice ?? CAPTIONING_OFF,
      push: (input, signal) => syncCall((call) => bridgeTrpc(call).sync.pushMessages.mutate(input, { signal })),
      wipe: (signal) => syncCall((call) => bridgeTrpc(call).sync.wipe.mutate(undefined, { signal })),
      onCloudCopy: (view) => {
        if (this.sync === sync) for (const listener of this.listeners) listener(view);
      },
      onHealth: () => {
        if (this.sync === sync) this.healthChanged();
      },
    });
    this.sync = sync;
    void this.stopped.then(() => {
      if (this.sync === sync) sync.start();
    });
  }

  /**
   * The owner chose "Reset Cloud Copy…": asks to confirm (a click while another alert is open is ignored), and on Reset
   * asks the running sync for a reset; nothing when no sync runs by then (no longer Linked).
   */
  async reset(): Promise<void> {
    if ((await this.options.alerts.show(resetAlert())) === RESET_CHOSEN) this.sync?.reset();
  }

  /** Stops the sync running, if any, telling the health listeners it has none now (F023), and waits for every one to stop. */
  async stop(): Promise<void> {
    const sync = this.sync;
    this.sync = undefined;
    if (sync !== undefined) {
      this.stopped = Promise.all([this.stopped, sync.stop()]);
      this.healthChanged();
    }
    await this.stopped;
  }

  private healthChanged(): void {
    for (const listener of this.healthListeners) listener();
  }
}
