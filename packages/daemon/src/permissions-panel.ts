// The tray popover's Permissions panel, main side; permissions are local, so it has no not-linked state. Opening the
// popover runs an explicit check. Open System Settings opens only a fixed pane for a known id; anything else throws,
// so the controller refuses it. Nothing here logs.
import { isRecord } from './bridge-list-feed.js';
import { PERMISSION_IDS, SETTINGS_URLS, type PermissionCheck, type PermissionId, type PermissionView } from './permissions.js';
import type { PopoverPanel } from './popover-window.js';

/** Named again in popover-preload.cts's PANELS table. */
export const PERMISSIONS_CHANNELS = { snapshot: 'permissions:snapshot', check: 'permissions:check', openSettings: 'permissions:open-settings' } as const;
/** Must match the id renderer/panels/permissions.js registers; the menu's permission-lost line opens it. */
export const PERMISSIONS_PANEL_ID = 'permissions';
/** checkedAt is ISO, null before the first check. */
export type PermissionsSnapshot = { state: 'loaded'; checkedAt: string | null; checking: boolean; permissions: PermissionView[] };

const DONE = { ok: true } as const;

/** `open` is main's shell.openExternal. */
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
  return { state: 'loaded', checkedAt: checkedAt === undefined ? null : new Date(checkedAt).toISOString(), checking, permissions };
}

// Untrusted page input: throws for anything but a known permission id.
function permissionIdOf(input: unknown): PermissionId {
  const id = isRecord(input) ? input['id'] : undefined;
  if (!PERMISSION_IDS.includes(id as PermissionId)) throw new Error('not a permission');
  return id as PermissionId;
}
