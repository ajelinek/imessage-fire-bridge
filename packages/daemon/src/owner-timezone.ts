// Sends the Mac's time zone to the bridge each time the link opens, so a scheduled send naming no zone is read in the
// owner's; a failed call waits for the next link open. Lines name the zone and an error's class only.
import { readlinkSync } from 'node:fs';
import { isTimeZone } from '../../function/src/local-time.js';
import type { BridgeCallOptions } from './link.js';
import type { Logger } from './logger.js';
import { bridgeTrpc } from './trpc.js';

/** Tests' seam: the system's zone when omitted. */
export type OwnerTimezoneOptions = { read?: () => string };
type SyncOptions = OwnerTimezoneOptions & {
  logger: Logger;
  /** Renews an expired session as the app's other bridge calls do. */
  call: <T>(request: (call: BridgeCallOptions) => Promise<T>) => Promise<T>;
};

const LOCALTIME = '/etc/localtime';
const ZONEINFO = 'zoneinfo/';

/** Read fresh from /etc/localtime, since Node keeps the zone it started with; else Intl's. */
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
  private running: AbortController | undefined;

  constructor(private readonly options: SyncOptions) {}

  start(): void {
    if (this.running !== undefined) return;
    this.running = new AbortController();
    void this.send(this.running.signal);
  }

  /** Abandons a call in progress; the next start sends again. */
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
