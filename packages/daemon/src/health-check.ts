// The owner's health check: one fixed test text to a handle they typed, queued through the normal outbox and followed
// to an outcome. Safety: nothing is sent unlinked or paused, one run at a time, and a run that ends unsent cancels it.
// Privacy: the handle is kept in memory only; nothing here logs.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BridgeApp } from './app.js';
import { FULL_DISK_ACCESS_FIX } from './logger.js';
import type { SendPause } from './send-pause.js';
import { bridgeTrpc } from './trpc.js';

/** No digits, so it never reads as a one-time code. */
export const HEALTH_CHECK_TEXT = 'iMessage Fire Bridge health check. You can delete this message.';
export type HealthOutcome = 'passed' | 'failed' | 'refused' | 'timedOut';
export type HealthCheckView = { running: boolean; handle: string | undefined; status: string | undefined; outcome: HealthOutcome | undefined; message: string | undefined };
/** Shortened by tests. */
export type HealthCheckOptions = { pollMs?: number; timeoutMs?: number };
export type HealthCheckCore = Pick<BridgeApp, 'status' | 'callBridge'> & {
  sendPause: Pick<SendPause, 'paused'>;
  permissions: Pick<BridgeApp['permissions'], 'check' | 'noFullDiskAccess'>;
};

type Ended = Pick<HealthCheckView, 'outcome' | 'message'>;
type Followed = { status: string | undefined; reason: string | null | undefined };

const POLL_MS = 2_000;
const TIMEOUT_MS = 3 * 60_000;
const SENT: readonly (string | undefined)[] = ['sent', 'delivered'];
const NOT_SENT: readonly (string | undefined)[] = ['failed', 'unconfirmed', 'cancelled'];
// Statuses before this Mac takes the request: still one of these at the timeout means the Mac never picked it up.
const NOT_PICKED_UP: readonly (string | undefined)[] = [undefined, 'queued'];
const LOG_PATH = '~/Library/Logs/iMessage Fire Bridge/bridge.log';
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
    // Without Full Disk Access the Mac never takes a request, so the run would only wait out its timeout.
    await this.core.permissions.check();
    if (this.core.permissions.noFullDiskAccess) return refused(`This Mac can’t read Messages, so it can’t send or confirm the test text: ${FULL_DISK_ACCESS_FIX}, then run the check again.`);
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

  private async follow(requestId: string): Promise<Followed> {
    const { pollMs = POLL_MS, timeoutMs = TIMEOUT_MS } = this.options;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { status, reason } = await this.core.callBridge((options) => bridgeTrpc(options).outbox.status.query({ requestId }));
      if (status !== this.state.status) this.update({ status });
      const left = deadline - Date.now();
      if (status === 'delivered' || NOT_SENT.includes(status) || left <= 0) return { status, reason };
      await delay(Math.min(pollMs, left));
    }
  }

  private update(change: Partial<HealthCheckView>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }
}

// The bridge's reason is a fixed code (e.g. accessibility_denied), never the text or handle.
function endedAt({ status, reason }: Followed): Ended {
  if (status === 'delivered') return { outcome: 'passed', message: 'Delivered: the bridge works end to end.' };
  if (NOT_SENT.includes(status)) return { outcome: 'failed', message: `The test text ended ${status}${reason ? ` (${reason})` : ''}; see History for its attempts.` };
  if (status === 'sent') return { outcome: 'timedOut', message: 'Sent, but delivery is not confirmed yet.' };
  if (NOT_PICKED_UP.includes(status)) return { outcome: 'timedOut', message: `This Mac never picked up the test text, so it was cancelled. Check Permissions, and see ${LOG_PATH} for why.` };
  return { outcome: 'timedOut', message: `The test text was still ${status} at the timeout, so it was cancelled; see ${LOG_PATH} for why.` };
}
