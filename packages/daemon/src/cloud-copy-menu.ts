// The Linked menu's cloud-copy section (F007 overview "Menu"), beside the Connected Apps section: a separator, the
// disabled cloud-copy line (a history load's percent, a rebuild's phase and progress or an unfinished one resuming, or
// up to date), the disabled prompt line while a rebuild is recommended (TS007), "Rebuild Cloud Copy…" (disabled while
// a rebuild runs, so enabled during a plain load), and the "Rebuild Schedule" submenu of radio items, the saved choice
// selected, each enabled at all times (also during loads and rebuilds), and last (F008) "Attachment Captioning…", which
// opens the Captioning window and is enabled at all times. Outside Linked, only a disabled line saying an
// unfinished rebuild resumes when linked (TS014). Pure, so each state is tested without Electron; menu.ts places them.
import type { MenuItemConstructorOptions } from 'electron';
import type { CloudCopyView } from './history-state.js';
import type { MenuIntents } from './menu.js';
import { DEFAULT_SCHEDULE, type RebuildSchedule } from './rebuild-schedule.js';

/** What the section is built from: the cloud-copy view, with the rebuild schedule chosen (Off when omitted). */
export type CloudCopySection = CloudCopyView & { schedule?: RebuildSchedule };

const REBUILD_PROMPT = 'Messages on this Mac changed. Rebuild recommended.';
const RESUMES_WHEN_LINKED = 'Rebuild unfinished: resumes when linked';
const SCHEDULE_LABELS: Readonly<Record<RebuildSchedule, string>> = { off: 'Off', weekly: 'Weekly', monthly: 'Monthly' };
// The menu's numbers are formatted for en-US (F007 specs), as "1,104 removed".
const COUNT_FORMAT = new Intl.NumberFormat('en-US');

/** Outside Linked (TS014): the disabled line saying an unfinished rebuild resumes when linked; none otherwise. */
export function unlinkedCloudCopyItems(view: CloudCopyView | undefined): MenuItemConstructorOptions[] {
  return view?.kind === 'unfinished' ? [{ label: RESUMES_WHEN_LINKED, enabled: false }] : [];
}

/** The section for this view, its schedule selected; none until the history state is known (undefined). */
export function cloudCopyItems(view: CloudCopySection | undefined, intents: MenuIntents): MenuItemConstructorOptions[] {
  if (view === undefined) return [];
  const rebuilding = view.kind === 'unfinished' || view.kind === 'removing' || view.kind === 'reloading';
  return [
    { type: 'separator' },
    { label: cloudCopyLine(view), enabled: false },
    ...(view.rebuildRecommended ? [{ label: REBUILD_PROMPT, enabled: false }] : []),
    { label: 'Rebuild Cloud Copy…', enabled: !rebuilding, click: () => intents.rebuild() },
    { label: 'Rebuild Schedule', submenu: scheduleItems(view.schedule ?? DEFAULT_SCHEDULE, intents) },
    { label: 'Attachment Captioning…', click: () => intents.openCaptioning() },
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
function scheduleItems(chosen: RebuildSchedule, intents: MenuIntents): MenuItemConstructorOptions[] {
  return (Object.keys(SCHEDULE_LABELS) as RebuildSchedule[]).map((schedule) => ({
    label: SCHEDULE_LABELS[schedule],
    type: 'radio',
    checked: schedule === chosen,
    click: () => intents.setRebuildSchedule(schedule),
  }));
}
