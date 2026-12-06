// The tray popover's Permissions panel, main side (F024): what the permissions check (permissions.ts) last saw, in every
// app state (permissions are local, so there is no not-linked state). It publishes at start and on every change of the
// check; the popover opening runs an explicit check, as does the page's Check Again. Its Open System Settings intent
// takes only one of the three permission ids and opens that permission's fixed pane through the opener main gives it
// (shell.openExternal); an unknown id or malformed input throws, so the controller answers INTENT_REFUSED, and opens
// nothing. Nothing here logs.
import { isRecord } from './bridge-list-feed.js';
import { PERMISSION_IDS, SETTINGS_URLS, type PermissionCheck, type PermissionId, type PermissionView } from './permissions.js';
import type { PopoverPanel } from './popover-window.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const PERMISSIONS_CHANNELS = { snapshot: 'permissions:snapshot', check: 'permissions:check', openSettings: 'permissions:open-settings' } as const;
/** The panel's id in the popover's page (renderer/panels/permissions.js), which the menu's permission-lost line opens. */
export const PERMISSIONS_PANEL_ID = 'permissions';
/** What the panel shows: when last checked (ISO; null before the first), whether a check runs, whether any permission needs granting again after a rebuild, and each permission in order. */
export type PermissionsSnapshot = { state: 'loaded'; checkedAt: string | null; checking: boolean; rebuilt: boolean; permissions: PermissionView[] };

// Every intent's one answer, once it is done.
const DONE = { ok: true } as const;

/** The Permissions panel on this check, opening System Settings' panes through `open`, for the popover's controller. */
export function permissionsPanel(check: Pick<PermissionCheck, 'view' | 'onChange' | 'check'>, open: (url: string) => void | Promise<void>): PopoverPanel {
  return {
    snapshotChannel: PERMISSIONS_CHANNELS.snapshot,
    intents: {
      [PERMISSIONS_CHANNELS.check]: async () => {
        await check.check();
        return DONE;
      },
      [PERMISSIONS_CHANNELS.openSettings]: async (input) => {
        await open(SETTINGS_URLS[permissionIdOf(input)]);
        return DONE;
      },
    },
    start: (publish) => {
      const show = (): void => publish(permissionsSnapshot(check));
      check.onChange(show);
      show();
    },
    opened: () => void check.check(),
  };
}

function permissionsSnapshot({ view }: Pick<PermissionCheck, 'view'>): PermissionsSnapshot {
  const { checkedAt, checking, permissions } = view;
  return { state: 'loaded', checkedAt: checkedAt === undefined ? null : new Date(checkedAt).toISOString(), checking, rebuilt: permissions.some(({ regrant }) => regrant), permissions };
}

// The page's { id } (untrusted) as one of the three permissions; throws for anything else.
function permissionIdOf(input: unknown): PermissionId {
  const id = isRecord(input) ? input['id'] : undefined;
  if (!PERMISSION_IDS.includes(id as PermissionId)) throw new Error('not a permission');
  return id as PermissionId;
}
