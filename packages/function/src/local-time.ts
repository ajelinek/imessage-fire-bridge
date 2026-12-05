// F016: local wall-clock times in IANA time zones, with Intl only (no Temporal in Node 22, no date library). A scheduled
// send's sendAt is a local date-time with no offset, read in a zone; it is stored as the instant it names and shown back
// as the local time that instant has in that zone. A dependency-free leaf module: the daemon compiles it into its own
// build (it reads the Mac's zone with isTimeZone), so it must import nothing.

/** A local date-time with no offset: YYYY-MM-DDTHH:mm, or YYYY-MM-DDTHH:mm:ss. */
export const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const DAY_MS = 24 * 60 * 60 * 1_000;
// The instants a Firestore timestamp holds, 0001-01-01T00:00:00Z to 9999-12-31T23:59:59Z; a local time is taken only a
// day inside them, so the instant it names in any zone can be stored.
const EARLIEST_MS = -62_135_596_800_000;
const LATEST_MS = 253_402_300_799_000;

/** A date and time's fields: year, month (1-12), day, hour (0-23), minute and second. */
type Fields = [number, number, number, number, number, number];

/** The zone's canonical IANA name, as Intl resolves it (e.g. america/chicago -> America/Chicago); undefined for none. */
export function canonicalTimeZone(zone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Whether Intl knows this zone. */
export function isTimeZone(zone: string): boolean {
  return canonicalTimeZone(zone) !== undefined;
}

/**
 * The local date-time's fields read as if they were UTC, epoch ms: undefined when it is not LOCAL_DATE_TIME, names no
 * real date and time (2027-02-30, 24:00), or lies outside what a stored timestamp holds.
 */
export function wallClockMs(local: string): number | undefined {
  const fields = LOCAL_DATE_TIME.exec(local)?.slice(1).map((field = '0') => Number(field)) as Fields | undefined;
  if (fields === undefined) return undefined;
  const ms = utcMs(fields);
  return isRealDateTime(ms, fields) && ms >= EARLIEST_MS + DAY_MS && ms <= LATEST_MS - DAY_MS ? ms : undefined;
}

/**
 * The instant (epoch ms) a local date-time names in a zone, as Temporal's 'compatible' disambiguation picks it: a time
 * the zone skips (a DST gap) moves forward by the gap's length; a time it has twice (a DST overlap) is the earlier one.
 * Throws a RangeError for a local time wallClockMs refuses.
 */
export function instantOfLocal(local: string, zone: string): number {
  const wall = wallClockMs(local);
  if (wall === undefined) throw new RangeError('not a local date-time');
  // The zone's offsets a day either side: around one transition at most, the only two the local time can have.
  const before = offsetMs(wall - DAY_MS, zone);
  const after = offsetMs(wall + DAY_MS, zone);
  const matches = [wall - before, wall - after].filter((instant) => instant + offsetMs(instant, zone) === wall);
  return matches.length > 0 ? Math.min(...matches) : wall - before;
}

/** The local date-time (YYYY-MM-DDTHH:mm:ss) an instant has in a zone. */
export function localOfInstant(ms: number, zone: string): string {
  const [year, month, day, hour, minute, second] = fieldsOf(ms, zone).map((field) => String(field).padStart(2, '0'));
  return `${year?.padStart(4, '0')}-${month}-${day}T${hour}:${minute}:${second}`;
}

// The zone's offset from UTC at an instant, ms (local time minus UTC), to the second.
function offsetMs(instant: number, zone: string): number {
  const whole = Math.floor(instant / 1_000) * 1_000;
  return utcMs(fieldsOf(whole, zone)) - whole;
}

// These fields read as UTC, epoch ms (any year, 0-99 included, unlike Date.UTC).
function utcMs([year, month, day, hour, minute, second]: Fields): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

// Whether the instant read from these fields kept every one of them: no field overflowed into the next.
function isRealDateTime(ms: number, [, month, day, hour, minute, second]: Fields): boolean {
  const date = new Date(ms);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
}

// An instant's local date and time fields in a zone (24-hour clock).
function fieldsOf(ms: number, zone: string): Fields {
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const parts = new Map(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
  return (['year', 'month', 'day', 'hour', 'minute', 'second'] as const).map((type) => parts.get(type) ?? 0) as Fields;
}
