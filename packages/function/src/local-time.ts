// Local wall-clock times in IANA zones, with Intl only (no Temporal in Node 22, no date library).
// The daemon compiles this into its own build, so it must import nothing.

/** A local date-time with no offset: YYYY-MM-DDTHH:mm, or YYYY-MM-DDTHH:mm:ss. */
export const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const DAY_MS = 24 * 60 * 60 * 1_000;
// Firestore's timestamp range; a local time is accepted only a day inside it, so its instant in any zone can be stored.
const EARLIEST_MS = -62_135_596_800_000;
const LATEST_MS = 253_402_300_799_000;

/** year, month (1-12), day, hour (0-23), minute, second. */
type Fields = [number, number, number, number, number, number];

/** The zone's canonical IANA name (america/chicago -> America/Chicago); undefined for an unknown zone. */
export function canonicalTimeZone(zone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export function isTimeZone(zone: string): boolean {
  return canonicalTimeZone(zone) !== undefined;
}

/** The local date-time read as UTC, epoch ms; undefined if malformed, not a real date-time (2027-02-30, 24:00), or unstorable. */
export function wallClockMs(local: string): number | undefined {
  const fields = LOCAL_DATE_TIME.exec(local)?.slice(1).map((field = '0') => Number(field)) as Fields | undefined;
  if (fields === undefined) return undefined;
  const ms = utcMs(fields);
  return isRealDateTime(ms, fields) && ms >= EARLIEST_MS + DAY_MS && ms <= LATEST_MS - DAY_MS ? ms : undefined;
}

/**
 * The instant a local date-time names in a zone, with Temporal's 'compatible' disambiguation: a DST-gap time moves
 * forward by the gap, a DST-overlap time takes the earlier instant. Throws a RangeError for what wallClockMs refuses.
 */
export function instantOfLocal(local: string, zone: string): number {
  const wall = wallClockMs(local);
  if (wall === undefined) throw new RangeError('not a local date-time');
  // The offsets a day either side span at most one transition, so they are the only two the local time can have.
  const before = offsetMs(wall - DAY_MS, zone);
  const after = offsetMs(wall + DAY_MS, zone);
  const matches = [wall - before, wall - after].filter((instant) => instant + offsetMs(instant, zone) === wall);
  return matches.length > 0 ? Math.min(...matches) : wall - before;
}

/** An instant's local date-time (YYYY-MM-DDTHH:mm:ss) in a zone. */
export function localOfInstant(ms: number, zone: string): string {
  const [year, month, day, hour, minute, second] = fieldsOf(ms, zone).map((field) => String(field).padStart(2, '0'));
  return `${year?.padStart(4, '0')}-${month}-${day}T${hour}:${minute}:${second}`;
}

// Local time minus UTC at an instant, ms, to the second.
function offsetMs(instant: number, zone: string): number {
  const whole = Math.floor(instant / 1_000) * 1_000;
  return utcMs(fieldsOf(whole, zone)) - whole;
}

// Unlike Date.UTC, handles years 0-99 literally.
function utcMs([year, month, day, hour, minute, second]: Fields): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

// True when no field overflowed into the next (Date silently rolls 02-30 into March).
function isRealDateTime(ms: number, [, month, day, hour, minute, second]: Fields): boolean {
  const date = new Date(ms);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
}

function fieldsOf(ms: number, zone: string): Fields {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const parts = new Map(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return (['year', 'month', 'day', 'hour', 'minute', 'second'] as const).map((type) => parts.get(type) ?? 0) as Fields;
}
