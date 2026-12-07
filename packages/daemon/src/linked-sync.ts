// The live message sync while linked: started when the app becomes Linked, stopped when it leaves.
// Each sync waits for every earlier one to stop, so one pass runs at a time and reads the last saved watermark.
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
    alerts: AlertGate;
  };
type CloudCopyListener = (view: CloudCopyView) => void;

export class LinkedSync {
  /** The owner's captioning choice (only with options.messageSync), read once from this Mac's file. */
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

  /** The running sync's cloud-copy view; undefined until its state is known or while none runs. */
  get cloudCopy(): CloudCopyView | undefined {
    return this.sync?.cloudCopy;
  }

  onChange(listener: CloudCopyListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Undefined while no sync runs. */
  get health(): SyncHealthView | undefined {
    return this.sync?.health;
  }

  /** Fires on each health change, and when the sync stops. */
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

  /** Confirms "Reset Cloud Copy…" first; does nothing if no sync runs by then (no longer Linked). */
  async reset(): Promise<void> {
    if ((await this.options.alerts.show(resetAlert())) === RESET_CHOSEN) this.sync?.reset();
  }

  /** Stops the running sync, if any, and waits for every earlier one to stop. */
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
