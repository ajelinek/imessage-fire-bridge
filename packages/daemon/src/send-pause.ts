// The Mac app's one owner of whether every send is paused; undefined while unlinked or until first read. A read or set
// still in flight when Linked is left changes nothing. Lines name the event and an error's class only.
import type { BridgeCallOptions } from './link.js';
import type { Logger } from './logger.js';
import { bridgeTrpc } from './trpc.js';

type SendPauseOptions = {
  logger: Logger;
  /** Renews an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
};
type PauseListener = (paused: boolean | undefined) => void;

export class SendPause {
  private value: boolean | undefined;
  private readonly listeners = new Set<PauseListener>();
  // Counts each clear, so an answer to a call made before it is dropped.
  private generation = 0;

  constructor(private readonly options: SendPauseOptions) {}

  get paused(): boolean | undefined {
    return this.value;
  }

  /** Fires on every change, to undefined too. */
  onChange(listener: PauseListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** A failure is logged and leaves the value as it is. */
  async refresh(): Promise<void> {
    const generation = this.generation;
    try {
      const { sendsPaused } = await this.options.call((options) => bridgeTrpc(options).settings.sendsPaused.query());
      this.adoptFrom(generation, sendsPaused);
    } catch (error) {
      this.options.logger.error(`send pause not read (${error instanceof Error ? error.name : 'error'})`);
    }
  }

  /** Adopts the bridge's answer; on failure rejects with the value unchanged. */
  async set(paused: boolean): Promise<void> {
    const generation = this.generation;
    const { sendsPaused } = await this.options.call((options) => bridgeTrpc(options).settings.setSendsPaused.mutate({ paused }));
    this.adoptFrom(generation, sendsPaused);
  }

  /** A value learned elsewhere: a claim the bridge declined as paused. */
  observe(paused: boolean): void {
    this.adopt(paused);
  }

  /** On leaving Linked. */
  clear(): void {
    this.generation += 1;
    this.adopt(undefined);
  }

  private adoptFrom(generation: number, paused: boolean): void {
    if (generation === this.generation) this.adopt(paused);
  }

  private adopt(paused: boolean | undefined): void {
    if (paused === this.value) return;
    this.value = paused;
    for (const listener of this.listeners) listener(paused);
  }
}
