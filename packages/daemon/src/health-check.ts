// The owner's health check: one fixed test text to a handle they typed, queued through the normal outbox and followed
// to an outcome. Safety: nothing is sent unlinked or paused, one run at a time, and a run that ends unsent cancels it.
// Privacy: the handle is kept in memory only; nothing here logs.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BridgeApp } from './app.js';
import type { SendPause } from './send-pause.js';
import { bridgeTrpc } from './trpc.js';

/** No digits, so it never reads as a one-time code. */
export const HEALTH_CHECK_TEXT = 'iMessage Fire Bridge health check. You can delete this message.';
export type HealthOutcome = 'passed' | 'failed' | 'refused' | 'timedOut';
export type HealthCheckView = { running: boolean; handle: string | undefined; status: string | undefined; outcome: HealthOutcome | undefined; message: string | undefined };
/** Shortened by tests. */
export type HealthCheckOptions = { pollMs?: number; timeoutMs?: number };
export type HealthCheckCore = Pick<BridgeApp, 'status' | 'callBridge'> & { sendPause: Pick<SendPause, 'paused'> };

type Ended = Pick<HealthCheckView, 'outcome' | 'message'>;

const POLL_MS = 2_000;
const TIMEOUT_MS = 3 * 60_000;
const SENT: readonly (string | undefined)[] = ['sent', 'delivered'];
const NOT_SENT: readonly (string | undefined)[] = ['failed', 'unconfirmed', 'cancelled'];
const refused = (message: string): Ended => ({ outcome: 'refused', message });

export class HealthCheck {
  private readonly listeners = new Set<() => void>();
  private inFlight: Promise<void> | undefined;
  private state: HealthCheckView = { running: false, handle: undefined, status: undefined, outcome: undefined, message: undefined };

  constructor(
    private readonly core: HealthCheckCore,
    private readonly options: HealthCheckOptions = {},
  ) {}

  get view(): HealthCheckView {
    return { ...this.state };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Never rejects; while a run is in flight, returns that run. */
  run(handle = ''): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight;
    const to = handle.trim();
    this.update({ running: true, handle: to || this.state.handle, status: undefined, outcome: undefined, message: undefined });
    this.inFlight = this.attempt(to).then((ended) => {
      this.inFlight = undefined;
      this.update({ ...ended, running: false });
    });
    return this.inFlight;
  }

  private async attempt(to: string): Promise<Ended> {
    if (to === '') return refused('Enter a phone number or email you own.');
    if (this.core.status?.state !== 'linked') return refused('This Mac isn’t linked: sign in first, then run the check again.');
    if (this.core.sendPause.paused === true) return refused('Sending is paused: turn off Pause All Sends, then run the check again.');
    const requestId = randomUUID();
    try {
      const create = { requestId, to, text: HEALTH_CHECK_TEXT, askedBy: { kind: 'owner' } } as const;
      await this.core.callBridge((options) => bridgeTrpc(options).outbox.create.mutate(create));
      return endedAt(await this.follow(requestId));
    } catch {
      return { outcome: 'failed', message: 'The bridge refused the test text or didn’t answer; check the handle and that the menu shows Linked.' };
    } finally {
      // Never a text left to go out later (even when the create's answer was lost); a refused cancel is ignored.
      const { status } = this.state;
      if (!SENT.includes(status) && !NOT_SENT.includes(status)) await this.core.callBridge((options) => bridgeTrpc(options).outbox.cancel.mutate({ requestId })).catch(() => undefined);
    }
  }

  private async follow(requestId: string): Promise<string | undefined> {
    const { pollMs = POLL_MS, timeoutMs = TIMEOUT_MS } = this.options;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status } = await this.core.callBridge((options) => bridgeTrpc(options).outbox.status.query({ requestId }));
      if (status !== this.state.status) this.update({ status });
      const left = deadline - Date.now();
      if (status === 'delivered' || NOT_SENT.includes(status) || left <= 0) return status;
      await delay(Math.min(pollMs, left));
    }
  }

  private update(change: Partial<HealthCheckView>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

function endedAt(status: string | undefined): Ended {
  if (status === 'delivered') return { outcome: 'passed', message: 'Delivered: the bridge works end to end.' };
  if (NOT_SENT.includes(status)) return { outcome: 'failed', message: 'The test text wasn’t confirmed sent; see History for the reason.' };
  if (status === 'sent') return { outcome: 'timedOut', message: 'Sent, but delivery is not confirmed yet.' };
  return { outcome: 'timedOut', message: 'No answer in time, so the test text was cancelled.' };
}
