// F016: the owner's time zone on the bridge (settings.setOwnerTimezone), kept in step with the Mac's while linked, so a
// scheduled send that names no zone is read in the owner's: sent when the link opens, then checked every checkMs and sent
// again whenever it differs from the last one the bridge took; a call that fails is made again at the next check. The
// Mac's zone is read fresh each time from /etc/localtime (Node keeps the zone it started with, so Intl alone would miss
// a change), else Intl's. Lines name the zone and an error's class only.
import { readlinkSync } from 'node:fs';
import { isTimeZone } from '../../function/src/local-time.js';
import type { BridgeCallOptions } from './link.js';
import type { Logger } from './logger.js';
import { setOwnerTimezone } from './trpc.js';

/** Where the Mac's zone is read and how often it is checked (tests' seams): the system's, every minute, when omitted. */
export type OwnerTimezoneOptions = { read?: () => string; checkMs?: number };
type SyncOptions = OwnerTimezoneOptions & {
  logger: Logger;
  /** Makes a call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
};

const CHECK_MS = 60_000;
// The system zone's link, and the folder of zone files whose path below it names the zone.
const LOCALTIME = '/etc/localtime';
const ZONEINFO = 'zoneinfo/';

/** The Mac's time zone now: the IANA zone /etc/localtime links to, else the one Intl resolves. */
export function systemTimezone(): string {
  try {
    const target = readlinkSync(LOCALTIME);
    const at = target.indexOf(ZONEINFO);
    const zone = target.slice(at + ZONEINFO.length);
    if (at >= 0 && isTimeZone(zone)) return zone;
  } catch {
    // No link to read: Intl's zone.
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export class OwnerTimezoneSync {
  // While started, what a stop aborts: the call in progress and the next check.
  private running: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  // The zone the bridge last took since this start; none yet, so the first check sends it.
  private accepted: string | undefined;

  constructor(private readonly options: SyncOptions) {}

  /** Sends the Mac's zone now, and again whenever a check finds it changed (or the last call failed), until stopped. */
  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    this.accepted = undefined;
    void this.check(this.running.signal);
  }

  /** Stops checking, abandoning a call in progress. */
  stop(): void {
    this.running?.abort();
    this.running = undefined;
    clearTimeout(this.timer);
  }

  private async check(signal: AbortSignal): Promise<void> {
    const { read = systemTimezone, checkMs = CHECK_MS, logger, call } = this.options;
    const zone = read();
    if (zone !== this.accepted) {
      try {
        await call((options) => setOwnerTimezone(options, zone, signal));
        this.accepted = zone;
        logger.info(`owner time zone sent: ${zone}`);
      } catch (error) {
        if (!signal.aborted) logger.error(`owner time zone not sent (${error instanceof Error ? error.name : 'error'}): ${zone}`);
      }
    }
    if (!signal.aborted) this.timer = setTimeout(() => void this.check(signal), checkMs);
  }
}
