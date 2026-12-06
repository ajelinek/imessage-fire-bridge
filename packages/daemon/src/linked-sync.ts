// The live message sync while linked (F005-F007), split from app.ts: BridgeApp starts it when it becomes Linked and
// stops it when it leaves. Each sync waits for the stop of every earlier one, so one pass runs at a time and the
// watermark it reads is the last one saved. Its push and wipe calls (trpc.ts) go through the app's sync call, which
// renews an expired session and holds at an API mismatch. Also the cloud-copy view the menu shows for the sync running
// (none until its history state is known; while none runs, unfinished if the saved file holds a rebuild's phase, read
// at construction and when a sync stops, so the menu outside Linked can say so), with a listener for each change, the
// owner's rebuild, confirmed in an alert through the app's one-alert gate, and the rebuild schedule kept on this Mac,
// which each sync checks on its passes, so only while Linked, starting a rebuild that falls due with no alert (F007);
// and (F008) the owner's captioning choice kept on this Mac, which each sync reads as it checks a message to caption.
// F023: the running sync's health (its last confirmed pass, and whether it fails persistently; none while none runs),
// with a listener for each change of the sync running, and one more when a stop drops it.
import type { AlertGate } from './alert-gate.js';
import type { AppOptions } from './app-options.js';
import { savedHistory, type CloudCopyView } from './history-state.js';
import { CAPTIONING_OFF, CaptioningSetting } from './captioning-setting.js';
import type { BridgeCallOptions } from './link.js';
import { rebuildAlert, REBUILD_CHOSEN } from './menu.js';
import { RebuildScheduleSetting } from './rebuild-schedule.js';
import type { SyncHealthView } from './sync-health.js';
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

// The view while no sync runs and a rebuild is unfinished: the menu outside Linked says it resumes when linked (TS014).
const UNFINISHED: CloudCopyView = { kind: 'unfinished' };

export class LinkedSync {
  /** The rebuild schedule the owner chose (only with options.messageSync), read once from this Mac's file. */
  readonly schedule: RebuildScheduleSetting | undefined;
  /** The owner's captioning choice (F008; only with options.messageSync), read once from this Mac's file. */
  readonly captioning: CaptioningSetting | undefined;
  private readonly listeners = new Set<CloudCopyListener>();
  private readonly healthListeners = new Set<() => void>();
  // The sync running (only with options.messageSync), and the stop of every earlier one.
  private sync: MessageSync | undefined;
  private stopped: Promise<unknown> = Promise.resolve();
  // Whether the saved file holds a rebuild's phase for this bridge, read at construction and when a sync stops (only a
  // sync changes it), for the menu while none runs.
  private rebuildUnfinished: boolean;

  constructor(private readonly options: LinkedSyncOptions) {
    const { messageSync } = options;
    if (messageSync !== undefined) {
      this.schedule = new RebuildScheduleSetting({ userDataDir: messageSync.userDataDir, now: messageSync.now ?? Date.now });
      this.captioning = new CaptioningSetting({ userDataDir: messageSync.userDataDir });
    }
    this.rebuildUnfinished = this.readRebuildUnfinished();
  }

  /**
   * What the menu's cloud-copy line shows: the sync running's view (undefined until its history state is known); while
   * none runs, unfinished when the saved file holds a rebuild's phase for this bridge (TS014), else undefined.
   */
  get cloudCopy(): CloudCopyView | undefined {
    if (this.sync !== undefined) return this.sync.cloudCopy;
    return this.rebuildUnfinished ? UNFINISHED : undefined;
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
      rebuildDue: (lastFinishedAt) => this.schedule?.isDue(lastFinishedAt) ?? false,
      captioning: () => this.captioning?.choice ?? CAPTIONING_OFF,
      push: (input, signal) => syncCall((call) => pushMessages(call, input, signal)),
      wipe: (signal) => syncCall((call) => wipeCloudCopy(call, signal)),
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
   * The owner chose "Rebuild Cloud Copy…": asks to confirm (a click while another alert is open is ignored), and on
   * Rebuild starts a rebuild, unless no sync runs by then (no longer Linked) or a rebuild already runs.
   */
  async rebuild(): Promise<void> {
    if ((await this.options.alerts.show(rebuildAlert())) !== REBUILD_CHOSEN) return;
    if (this.sync?.rebuilding === false) this.sync.rebuild();
  }

  /**
   * Stops the sync running, if any, reading again whether a rebuild is unfinished (before the status that stopped it
   * publishes) and telling the health listeners it has none now (F023), and waits for every one started to stop.
   */
  async stop(): Promise<void> {
    const sync = this.sync;
    this.sync = undefined;
    if (sync !== undefined) {
      this.rebuildUnfinished = this.readRebuildUnfinished();
      this.stopped = Promise.all([this.stopped, sync.stop()]);
      this.healthChanged();
    }
    await this.stopped;
  }

  private healthChanged(): void {
    for (const listener of this.healthListeners) listener();
  }

  // Whether the saved file holds a rebuild's phase for this bridge; never without message sync.
  private readRebuildUnfinished(): boolean {
    const { messageSync, bridgeUrl } = this.options;
    return messageSync !== undefined && savedHistory({ userDataDir: messageSync.userDataDir, bridgeUrl })?.phase !== undefined;
  }
}
