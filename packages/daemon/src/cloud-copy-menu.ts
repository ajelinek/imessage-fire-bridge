// The Linked menu's cloud-copy section (F007 overview "Menu"), beside the Connected Apps section: a separator, the
// disabled cloud-copy line (a history load's percent, a rebuild's phase and progress or an unfinished one resuming, or
// up to date), "Rebuild Cloud Copy…" (disabled while a rebuild runs), and the "Rebuild Schedule" submenu of radio
// items. Pure, so each state is tested without Electron; menu.ts places it.
import type { MenuItemConstructorOptions } from 'electron';
import type { CloudCopyView } from './history-state.js';
import type { MenuIntents } from './menu.js';

/** How often the cloud copy is rebuilt on its own: never (the default), weekly or monthly. */
export type RebuildSchedule = 'off' | 'weekly' | 'monthly';

const SCHEDULE_LABELS: Readonly<Record<RebuildSchedule, string>> = { off: 'Off', weekly: 'Weekly', monthly: 'Monthly' };
// The saved choice arrives with the schedule itself (F007 TS006); until then the default is selected.
const DEFAULT_SCHEDULE: RebuildSchedule = 'off';
// The menu's numbers are formatted for en-US (F007 specs), as "1,104 removed".
const COUNT_FORMAT = new Intl.NumberFormat('en-US');

/** The section for this view; none until the history state is known (undefined). */
export function cloudCopyItems(view: CloudCopyView | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (view === undefined) return [];
  const rebuilding = view.kind === 'unfinished' || view.kind === 'removing' || view.kind === 'reloading';
  return [
    { type: 'separator' },
    { label: cloudCopyLine(view), enabled: false },
    { label: 'Rebuild Cloud Copy…', enabled: !rebuilding, click: () => intents.rebuild() },
    { label: 'Rebuild Schedule', submenu: scheduleItems(intents) },
  ];
}

// The cloud-copy line for this view.
function cloudCopyLine(view: CloudCopyView): string {
  switch (view.kind) {
    case 'loading':
      return `Loading history… ${view.percent}%`;
    case 'removing':
      return view.removed === undefined ? 'Rebuilding: removing old copy…' : `Rebuilding: removing old copy… ${COUNT_FORMAT.format(view.removed)} removed`;
    case 'reloading':
      return `Rebuilding: reloading… ${view.percent}%`;
    case 'unfinished':
      return 'Rebuild unfinished: resuming…';
    default:
      return 'Cloud copy up to date';
  }
}

// One radio item per schedule, the chosen one selected.
function scheduleItems(intents: MenuIntents): MenuItemConstructorOptions[] {
  return (Object.keys(SCHEDULE_LABELS) as RebuildSchedule[]).map((schedule) => ({
    label: SCHEDULE_LABELS[schedule],
    type: 'radio',
    checked: schedule === DEFAULT_SCHEDULE,
    click: () => intents.setRebuildSchedule(schedule),
  }));
}
