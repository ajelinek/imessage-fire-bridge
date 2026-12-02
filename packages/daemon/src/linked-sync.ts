// The live message sync while linked (F005-F007), split from app.ts: BridgeApp starts it when it becomes Linked and
// stops it when it leaves. Each sync waits for the stop of every earlier one, so one pass runs at a time and the
// watermark it reads is the last one saved. Also the cloud-copy view the menu shows for the sync running (none while
// none runs, or until its history state is known), with a listener for each change (F007).
import type { AppOptions } from './app-options.js';
import type { CloudCopyView } from './history-state.js';
import { MessageSync, type MessageSyncOptions } from './sync.js';

export type LinkedSyncOptions = Pick<AppOptions, 'messageSync' | 'logger'> & Pick<MessageSyncOptions, 'bridgeUrl' | 'push'>;
type CloudCopyListener = (view: CloudCopyView) => void;

export class LinkedSync {
  private readonly listeners = new Set<CloudCopyListener>();
  // The sync running (only with options.messageSync), and the stop of every earlier one.
  private sync: MessageSync | undefined;
  private stopped: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: LinkedSyncOptions) {}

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
    const { messageSync, logger, bridgeUrl, push } = this.options;
    if (messageSync === undefined || this.sync !== undefined) return;
    const sync: MessageSync = new MessageSync({
      ...messageSync,
      bridgeUrl,
      logger,
      push,
      onCloudCopy: (view) => {
        if (this.sync === sync) for (const listener of this.listeners) listener(view);
      },
    });
    this.sync = sync;
    void this.stopped.then(() => {
      if (this.sync === sync) sync.start();
    });
  }

  /** Stops the sync running, if any, and waits for every one started to stop. */
  async stop(): Promise<void> {
    const sync = this.sync;
    this.sync = undefined;
    if (sync !== undefined) this.stopped = Promise.all([this.stopped, sync.stop()]);
    await this.stopped;
  }
}
