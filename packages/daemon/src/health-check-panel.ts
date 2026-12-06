// The tray popover's Health Check panel, main side (F027): what the health check (health-check.ts) shows, in every app
// state (the check reports sign-in and the link itself, so there is no not-linked state). It publishes at start and on
// every change of the check; opening the popover runs nothing. Its one intent, run, takes the page's { handle }
// (untrusted): a handle that is not a string, is longer than MAX_HANDLE_LENGTH or has a control character, or input
// that is not a record, throws, so the controller answers INTENT_REFUSED and nothing runs; a blank or absent handle runs
// the check without the test send. It answers once the run has started, never after it. Nothing here logs.
import { MAX_HANDLE_LENGTH } from '../../function/src/api-contract.js';
import { isRecord } from './bridge-list-feed.js';
import type { HealthCheck, HealthOutcome, HealthStepView } from './health-check.js';
import type { PopoverPanel } from './popover-window.js';

/** The panel's IPC channels: its snapshot, and its intent (named again in popover-preload.cts's PANELS table). */
export const HEALTH_CHECK_CHANNELS = { snapshot: 'health-check:snapshot', run: 'health-check:run' } as const;
/** The panel's id in the popover's page (renderer/panels/health-check.js), which the menu's "Run Health Check…" opens. */
export const HEALTH_CHECK_PANEL_ID = 'healthCheck';
/**
 * What the panel shows: whether a run runs, when the last one started and finished (ISO; null before any), the handle to
 * offer back (the one the owner last ran with), the exact text the next run sends, what the last run sent and to whom,
 * whether every send is paused (null: not known), the last run's outcome (null before one ends, and while running) and
 * each step in order.
 */
export type HealthCheckSnapshot = {
  state: 'loaded';
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  handle: string | null;
  text: string;
  testSend: { to: string; text: string } | null;
  paused: boolean | null;
  outcome: HealthOutcome | null;
  steps: HealthStepView[];
};

// The run intent's one answer, once the run has started.
const STARTED = { ok: true } as const;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The Health Check panel on this check, for the popover's controller. */
export function healthCheckPanel(check: Pick<HealthCheck, 'view' | 'onChange' | 'run'>): PopoverPanel {
  return {
    snapshotChannel: HEALTH_CHECK_CHANNELS.snapshot,
    intents: {
      [HEALTH_CHECK_CHANNELS.run]: (input) => {
        void check.run(handleOf(input));
        return STARTED;
      },
    },
    start: (publish) => {
      const show = (): void => publish(healthCheckSnapshot(check));
      check.onChange(show);
      show();
    },
  };
}

function healthCheckSnapshot({ view }: Pick<HealthCheck, 'view'>): HealthCheckSnapshot {
  const iso = (epochMs: number | undefined) => (epochMs === undefined ? null : new Date(epochMs).toISOString());
  return {
    state: 'loaded',
    running: view.running,
    startedAt: iso(view.startedAt),
    finishedAt: iso(view.finishedAt),
    handle: view.handle ?? null,
    text: view.text,
    testSend: view.testSend ?? null,
    paused: view.paused ?? null,
    outcome: view.outcome ?? null,
    steps: view.steps,
  };
}

// The page's { handle } (untrusted): the handle, or undefined when absent; throws for anything malformed.
function handleOf(input: unknown): string | undefined {
  if (!isRecord(input) || Array.isArray(input)) throw new Error('not a run');
  const { handle } = input;
  if (handle === undefined) return undefined;
  if (typeof handle !== 'string' || handle.length > MAX_HANDLE_LENGTH || CONTROL_CHARACTER.test(handle)) throw new Error('not a handle');
  return handle;
}
