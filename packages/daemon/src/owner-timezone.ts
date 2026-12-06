// F016: the owner's time zone on the bridge (settings.setOwnerTimezone), so a scheduled send naming no zone is read in
// the owner's: sent once each time the link opens; a failed call is made again at the next link open. The Mac's zone is
// read fresh from /etc/localtime (Node keeps the zone it started with), else Intl's. Lines name the zone and an error's class only.
import { readlinkSync } from 'node:fs';
import { isTimeZone } from '../../function/src/local-time.js';
import type { BridgeCallOptions } from './link.js';
import type { Logger } from './logger.js';
import { bridgeTrpc } from './trpc.js';

/** Where the Mac's zone is read (tests' seam): the system's when omitted. */
export type OwnerTimezoneOptions = { read?: () => string };
type SyncOptions = OwnerTimezoneOptions & {
  logger: Logger;
  /** Makes a call to the bridge while linked, renewing an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
};

// The system zone's link, and the folder of zone files whose path below it names the zone.
const LOCALTIME = '/etc/localtime';
const ZONEINFO = 'zoneinfo/';

/** The Mac's time zone now: the IANA zone /etc/localtime links to, else the one Intl resolves. */
function systemTimezone(): string {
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
  // While started, what a stop aborts: the call in progress.
  private running: AbortController | undefined;

  constructor(private readonly options: SyncOptions) {}

  /** Sends the Mac's zone once, until stopped. */
  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    void this.send(this.running.signal);
  }

  /** Stops, abandoning a call in progress; the next start sends again. */
  stop(): void {
    this.running?.abort();
    this.running = undefined;
  }

  private async send(signal: AbortSignal): Promise<void> {
    const { read = systemTimezone, logger, call } = this.options;
    const zone = read();
    try {
      await call((options) => bridgeTrpc(options).settings.setOwnerTimezone.mutate({ timezone: zone }, { signal }));
      logger.info(`owner time zone sent: ${zone}`);
    } catch (error) {
      if (!signal.aborted) logger.error(`owner time zone not sent (${error instanceof Error ? error.name : 'error'}): ${zone}`);
    }
  }
}
