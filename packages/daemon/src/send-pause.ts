// F019: the Mac app's one owner of whether every send is paused, which the menu's "Pause All Sends" checkbox, the sender
// and the Pending Sends panel (and later the status and badges) read. Unknown (undefined) while unlinked or until first
// read; read from the bridge on becoming linked, set through the bridge (adopting its answer), learned from a claim the
// bridge declined as paused, and cleared on leaving Linked. A read or set still in flight when Linked is left changes
// nothing. Every change of the value reaches each listener. Lines name the event and an error's class only.
import type { BridgeCallOptions } from './link.js';
import type { Logger } from './logger.js';
import { bridgeTrpc } from './trpc.js';

type SendPauseOptions = {
  logger: Logger;
  /** Makes a call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
};
type PauseListener = (paused: boolean | undefined) => void;

export class SendPause {
  private value: boolean | undefined;
  private readonly listeners = new Set<PauseListener>();
  // Counts each clear, so an answer to a call made before it is dropped.
  private generation = 0;

  constructor(private readonly options: SendPauseOptions) {}

  /** Whether every send is paused; undefined when not known (unlinked, or not read yet). */
  get paused(): boolean | undefined {
    return this.value;
  }

  /** Each change of the value (to undefined too), until the returned function is called. */
  onChange(listener: PauseListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reads the pause from the bridge; a failure is logged and leaves the value as it is. */
  async refresh(): Promise<void> {
    const generation = this.generation;
    try {
      const { sendsPaused } = await this.options.call((options) => bridgeTrpc(options).settings.sendsPaused.query());
      this.adoptFrom(generation, sendsPaused);
    } catch (error) {
      this.options.logger.error(`send pause not read (${error instanceof Error ? error.name : 'error'})`);
    }
  }

  /** Pauses or resumes every send through the bridge, adopting its answer; rejects, the value unchanged, when that fails. */
  async set(paused: boolean): Promise<void> {
    const generation = this.generation;
    const { sendsPaused } = await this.options.call((options) => bridgeTrpc(options).settings.setSendsPaused.mutate({ paused }));
    this.adoptFrom(generation, sendsPaused);
  }

  /** Adopts a value learned elsewhere: a claim the bridge declined as paused. */
  observe(paused: boolean): void {
    this.adopt(paused);
  }

  /** Back to not known, on leaving Linked. */
  clear(): void {
    this.generation += 1;
    this.adopt(undefined);
  }

  // An answer to a call made since the last clear.
  private adoptFrom(generation: number, paused: boolean): void {
    if (generation === this.generation) this.adopt(paused);
  }

  private adopt(paused: boolean | undefined): void {
    if (paused === this.value) return;
    this.value = paused;
    for (const listener of this.listeners) listener(paused);
  }
}
