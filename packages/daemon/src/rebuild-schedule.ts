// The rebuild schedule (F007 overview "Rebuild schedule"): how often the cloud copy is rebuilt on its own, kept on this
// Mac in its own file in the app's data folder (rebuild-schedule.json), apart from the per-bridge watermark file. It
// holds the choice (Off, the default for a missing or unreadable file, Weekly or Monthly) and, while a schedule is on,
// scheduleSince: when it was switched on from Off (switching between Weekly and Monthly keeps it). A rebuild is due once
// the later of the last finished load or rebuild and scheduleSince, plus the interval (a fixed 7 or 30 days), has
// passed; message sync checks on each pass, so only while Linked, and never shows an alert. Its fields are a choice and
// a time only, and nothing here logs.
import { join } from 'node:path';
import { readJsonFile, safeInteger, writeJsonFile } from './json-file.js';

/** How often the cloud copy is rebuilt on its own: never (the default), weekly or monthly. */
export type RebuildSchedule = (typeof SCHEDULES)[number];
export type RebuildScheduleOptions = {
  userDataDir: string;
  /** The time the app reads as now. */
  now: () => number;
};
/** The schedule as saved: its choice, and while one is on, when it was switched on. */
type SavedSchedule = { schedule: RebuildSchedule; since: number | undefined };

const SCHEDULE_FILE = 'rebuild-schedule.json';
const SCHEDULES = ['off', 'weekly', 'monthly'] as const;
/** The schedule with nothing chosen. */
export const DEFAULT_SCHEDULE: RebuildSchedule = 'off';
const DAY_MS = 24 * 60 * 60 * 1_000;
// Weekly is a fixed 7 days and Monthly a fixed 30 days (decided 2026-12-02).
const INTERVAL_MS: Readonly<Record<Exclude<RebuildSchedule, 'off'>, number>> = { weekly: 7 * DAY_MS, monthly: 30 * DAY_MS };

export class RebuildScheduleSetting {
  private saved: SavedSchedule;

  constructor(private readonly options: RebuildScheduleOptions) {
    this.saved = this.read();
  }

  /** The schedule the owner chose; Off until one is. */
  get choice(): RebuildSchedule {
    return this.saved.schedule;
  }

  /** The owner chose this schedule: saved at once, switched on from Off as of now; it never starts a rebuild itself. */
  choose(schedule: RebuildSchedule): void {
    const { since = this.options.now() } = this.saved;
    this.saved = { schedule, since: schedule === 'off' ? undefined : since };
    writeJsonFile(this.path(), { schedule, scheduleSince: this.saved.since });
  }

  /** Whether a rebuild is due, given when the last load or rebuild finished (undefined: none has). */
  isDue(lastFinishedAt: number | undefined): boolean {
    const { schedule, since } = this.saved;
    if (schedule === 'off' || since === undefined) return false;
    return this.options.now() >= Math.max(lastFinishedAt ?? since, since) + INTERVAL_MS[schedule];
  }

  // The saved schedule; Off for a missing or unreadable file, or a schedule saved on with no time.
  private read(): SavedSchedule {
    const saved = readJsonFile(this.path());
    const schedule = SCHEDULES.find((known) => known === saved?.['schedule']) ?? DEFAULT_SCHEDULE;
    const since = safeInteger(saved?.['scheduleSince']);
    return since !== undefined && schedule !== 'off' ? { schedule, since } : { schedule: DEFAULT_SCHEDULE, since: undefined };
  }

  private path(): string {
    return join(this.options.userDataDir, SCHEDULE_FILE);
  }
}
