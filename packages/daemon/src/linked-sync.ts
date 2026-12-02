// The live message sync while linked (F005-F007), split from app.ts: BridgeApp starts it when it becomes Linked and
// stops it when it leaves. Each sync waits for the stop of every earlier one, so one pass runs at a time and the
// watermark it reads is the last one saved. Its push and wipe calls (trpc.ts) go through the app's sync call, which
// renews an expired session and holds at an API mismatch. Also the cloud-copy view the menu shows for the sync running
// (none while none runs, or until its history state is known), with a listener for each change, the owner's rebuild,
// confirmed in an alert through the app's one-alert gate, and the rebuild schedule kept on this Mac, which each sync
// checks on its passes, so only while Linked, starting a rebuild that falls due with no alert (F007).
import type { AlertGate } from './alert-gate.js';
import type { AppOptions } from './app-options.js';
import type { CloudCopyView } from './history-state.js';
import type { BridgeCallOptions } from './link.js';
import { rebuildAlert, REBUILD_CHOSEN } from './menu.js';
import { RebuildScheduleSetting } from './rebuild-schedule.js';
import { MessageSync, type MessageSyncOptions } from './sync.js';
import { pushMessages, wipeCloudCopy } from './trpc.js';

export type LinkedSyncOptions = Pick<AppOptions, 'messageSync' | 'logger'> &
  Pick<MessageSyncOptions, 'bridgeUrl'> & {
    /** Makes a sync call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
    syncCall: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
    /** The app's alerts, one at a time. */
    alerts: AlertGate;
  };
type CloudCopyListener = (view: CloudCopyView) => void;

export class LinkedSync {
  /** The rebuild schedule the owner chose (only with options.messageSync), read once from this Mac's file. */
  readonly schedule: RebuildScheduleSetting | undefined;
  private readonly listeners = new Set<CloudCopyListener>();
  // The sync running (only with options.messageSync), and the stop of every earlier one.
  private sync: MessageSync | undefined;
  private stopped: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: LinkedSyncOptions) {
    const { messageSync } = options;
    if (messageSync !== undefined) this.schedule = new RebuildScheduleSetting({ userDataDir: messageSync.userDataDir, now: messageSync.now ?? Date.now });
  }

  /** What the menu's cloud-copy line shows; undefined while no sync runs or its history state is not known yet. */
  get cloudCopy(): CloudCopyView | undefined {
    return this.sync?.cloudCopy;
  }

  /** Each change to the cloud-copy view of the sync running. */
  onChange(listener: CloudCopyListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Starts a sync, once every earlier one has stopped (unless it is stopped meanwhile); nothing while one runs. */
  start(): void {
    const { messageSync, logger, bridgeUrl, syncCall } = this.options;
    if (messageSync === undefined || this.sync !== undefined) return;
    const sync: MessageSync = new MessageSync({
      ...messageSync,
      bridgeUrl,
      logger,
      rebuildDue: (lastFinishedAt) => this.schedule?.isDue(lastFinishedAt) ?? false,
      push: (input, signal) => syncCall((call) => pushMessages(call, input, signal)),
      wipe: (signal) => syncCall((call) => wipeCloudCopy(call, signal)),
      onCloudCopy: (view) => {
        if (this.sync === sync) for (const listener of this.listeners) listener(view);
      },
    });
    this.sync = sync;
    void this.stopped.then(() => {
      if (this.sync === sync) sync.start();
    });
  }

  /**
   * The owner chose "Rebuild Cloud Copy…": asks to confirm (a click while another alert is open is ignored), and on
   * Rebuild starts a rebuild, unless no sync runs by then (no longer Linked) or a rebuild already runs.
   */
  async rebuild(): Promise<void> {
    if ((await this.options.alerts.show(rebuildAlert())) !== REBUILD_CHOSEN) return;
    if (this.sync?.rebuilding === false) this.sync.rebuild();
  }

  /** Stops the sync running, if any, and waits for every one started to stop. */
  async stop(): Promise<void> {
    const sync = this.sync;
    this.sync = undefined;
    if (sync !== undefined) this.stopped = Promise.all([this.stopped, sync.stop()]);
    await this.stopped;
  }
}
