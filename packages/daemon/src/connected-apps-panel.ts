// The tray popover's Connected Apps panel, main side: every app signed in to the owner's bridge, this Mac marked, and the
// owner's revoke of one. Its snapshot is the bridge's own list (apps.list, through the core's bridge calls), kept by
// bridge-list-feed.ts as every popover panel's is, but not refetched on changes to the open send requests. The page's
// revoke is shape-checked here (an id string), never trusted, and answered "Revoked", or "Signed out" once revoking this
// Mac has signed the app out as when the bridge ends its sign-in; an app the bridge no longer holds is already gone. A
// refusal is a fixed line, never quoting the input.
import type { ConnectedAppsResult } from '../../function/src/router.js';
import type { BridgeApp } from './app.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import { BridgeRefusalError } from './link.js';
import type { IntentAnswer } from './pending-sends-panel.js';
import type { PopoverPanel } from './popover-window.js';
import { listConnectedApps, revokeConnectedApp } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const CONNECTED_APPS_CHANNELS = {
  snapshot: 'connected-apps:snapshot',
  revoke: 'connected-apps:revoke',
  refresh: 'connected-apps:refresh',
} as const;
/** What the panel shows: not linked, the first list loading, a list that couldn't be fetched, or the bridge's list. */
export type ConnectedAppsSnapshot = BridgeListSnapshot<ConnectedAppsResult>;
/** The core the panel reads and revokes through, and which signs out once this Mac is revoked. */
export type ConnectedAppsCore = BridgeListCore & Pick<BridgeApp, 'endRevokedSignIn'>;

const TRY_AGAIN = 'That didn’t work. Try again.';
const NOT_SENT: IntentAnswer = { ok: false, message: TRY_AGAIN };
const REVOKED: IntentAnswer = { ok: true, message: 'Revoked' };
const SIGNED_OUT: IntentAnswer = { ok: true, message: 'Signed out' };
const GONE: IntentAnswer = { ok: true, message: 'This app is no longer connected.' };
const NOT_FOUND_STATUS = 404;
// The page's line for a revoke the bridge refused, by its HTTP status.
const REFUSALS: Readonly<Record<number, string>> = { 400: TRY_AGAIN };

/** The Connected Apps panel on this core, for the popover's controller (popover-window.ts). */
export function connectedAppsPanel(core: ConnectedAppsCore): PopoverPanel {
  const feed = new BridgeListFeed(core, (options) => listConnectedApps(options), LOAD_FAILED, { refetchOnOutboxChange: false });
  return feed.panel(CONNECTED_APPS_CHANNELS, {
    [CONNECTED_APPS_CHANNELS.revoke]: async (input) => {
      if (!isRecord(input) || !isString(input['id'])) return NOT_SENT;
      const id = input['id'];
      return feed.change({
        // This Mac signs out inside the call, so the refetch that follows finds it unlinked.
        call: async (options) => {
          const revoked = await revokeConnectedApp(options, id).catch(goneAsUndefined);
          if (revoked?.isThisCaller === true) await core.endRevokedSignIn();
          return revoked;
        },
        answer: (revoked) => revokeAnswer(revoked?.isThisCaller),
        failed: (message): IntentAnswer => ({ ok: false, message }),
        refusals: REFUSALS,
      });
    },
  });
}

// A revoke the bridge answers 404 for found the app already gone: undefined. Any other failure stands.
function goneAsUndefined(error: unknown): undefined {
  if (error instanceof BridgeRefusalError && error.status === NOT_FOUND_STATUS) return undefined;
  throw error;
}

// The answer to a revoke that was made (this Mac or another app) or found the app already gone (undefined).
function revokeAnswer(isThisCaller: boolean | undefined): IntentAnswer {
  if (isThisCaller === undefined) return GONE;
  return isThisCaller ? SIGNED_OUT : REVOKED;
}
