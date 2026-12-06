// The tray popover's Health tab, main side (F027): publishes the health check's view at start and on every change;
// opening the popover runs nothing. Its one intent, run, takes the page's { handle } (untrusted): anything malformed
// throws, so the controller answers INTENT_REFUSED and nothing runs. Nothing here logs.
import { MAX_HANDLE_LENGTH } from '../../function/src/api-contract.js';
import { isRecord } from './bridge-list-feed.js';
import { HEALTH_CHECK_TEXT, type HealthCheck, type HealthOutcome } from './health-check.js';
import type { PopoverPanel } from './popover-window.js';

/** The panel's IPC channels: its snapshot, and its intent (named again in popover-preload.cts's PANELS table). */
export const HEALTH_CHECK_CHANNELS = { snapshot: 'health-check:snapshot', run: 'health-check:run' } as const;
/** The panel's id in the popover's page (renderer/panels/health-check.js), which the menu's "Run Health Check…" opens. */
export const HEALTH_CHECK_PANEL_ID = 'healthCheck';
/** What the panel shows: the run state, the handle to offer back, the exact text a run sends, the latest status and outcome. */
export type HealthCheckSnapshot = {
  state: 'loaded';
  running: boolean;
  handle: string | null;
  text: string;
  status: string | null;
  outcome: HealthOutcome | null;
  message: string | null;
};

// The run intent's one answer, once the run has started.
const STARTED = { ok: true } as const;
const CONTROL_CHARACTER = /\p{Cc}/u;

/** The Health tab on this check, for the popover's controller. */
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
      const show = (): void => {
        const { running, handle, status, outcome, message } = check.view;
        publish({ state: 'loaded', running, handle: handle ?? null, text: HEALTH_CHECK_TEXT, status: status ?? null, outcome: outcome ?? null, message: message ?? null } satisfies HealthCheckSnapshot);
      };
      check.onChange(show);
      show();
    },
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
