// The tray popover's Health tab, main side; opening the popover runs nothing. Malformed run input throws, so the
// controller refuses it and nothing runs. Nothing here logs.
import { MAX_HANDLE_LENGTH } from '../../function/src/api-contract.js';
import { isRecord } from './bridge-list-feed.js';
import { HEALTH_CHECK_TEXT, type HealthCheck, type HealthOutcome } from './health-check.js';
import type { PopoverPanel } from './popover-window.js';

/** Named again in popover-preload.cts's PANELS table. */
export const HEALTH_CHECK_CHANNELS = { snapshot: 'health-check:snapshot', run: 'health-check:run' } as const;
/** Must match the id renderer/panels/health-check.js registers; the menu's "Run Health Check…" opens it. */
export const HEALTH_CHECK_PANEL_ID = 'healthCheck';
/** text is the exact message a run sends. */
export type HealthCheckSnapshot = {
  state: 'loaded';
  running: boolean;
  handle: string | null;
  text: string;
  status: string | null;
  outcome: HealthOutcome | null;
  message: string | null;
};

// Answered once the run has started, not when it finishes.
const STARTED = { ok: true } as const;
const CONTROL_CHARACTER = /\p{Cc}/u;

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

// Untrusted page input: undefined when no handle is given; throws for anything malformed.
function handleOf(input: unknown): string | undefined {
  if (!isRecord(input) || Array.isArray(input)) throw new Error('not a run');
  const { handle } = input;
  if (handle === undefined) return undefined;
  if (typeof handle !== 'string' || handle.length > MAX_HANDLE_LENGTH || CONTROL_CHARACTER.test(handle)) throw new Error('not a handle');
  return handle;
}
