// F024 TS001-TS003, TS005, TS006: the permissions check, on a fake macOS so no test reads the real TCC state, runs the real osascript
// or opens System Settings. Full Disk Access is read from a fixture chat.db (sync-support's withMacFixture) or a stand-in
// answer, Accessibility from a stand-in for systemPreferences.isTrustedAccessibilityClient(false), and Automation from a
// stand-in osascript runner that answers only the fixed probe script (and fails the test on any other command). The
// Permissions panel runs on the popover's controller stand-ins (popover-support.ts), the menu as the other menu tests
// read it (menu-support.ts); the menu parts run on the emulator bridge with the app linked.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { ProcessResult, RunProcess } from '../src/keychain.js';
import { PERMISSIONS_CHANNELS, PERMISSIONS_PANEL_ID, permissionsPanel, type PermissionsSnapshot } from '../src/permissions-panel.js';
import { AUTOMATION_PROBE_SCRIPT, PermissionCheck, SETTINGS_URLS, type PermissionCheckOptions, type PermissionId } from '../src/permissions.js';
import { INTENT_REFUSED, POPOVER_SELECT_CHANNEL } from '../src/popover-window.js';
import { OSASCRIPT } from '../src/send-core.js';
import { attentionOf } from '../src/status-view.js';
import { latestSnapshot, openedPopover, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import {
  chooseFromMenu,
  clearCloudCopy,
  linkOwner,
  menuIconShown,
  menuShown,
  PERMISSION_LOST_LINE,
  statusSectionShown,
  withLaunchedApp,
  withMacFixture,
  type LaunchedApp,
} from './support.js';

const LINKED_TOOLTIP = 'iMessage Fire Bridge: Linked';
// The background poll, shortened from a minute; and how long the menu or a snapshot takes to follow a change.
const POLL_MS = 100;
const FOLLOW_MS = 5_000;
const IDS: PermissionId[] = ['fullDiskAccess', 'automation', 'accessibility'];
const ALL_GRANTED = IDS.map((id) => ({ id, status: 'granted' }));

/** What the fake osascript answers the Automation probe: Messages allows it, refuses it (-1743, or -1744), isn't running, another error, or osascript fails to run. */
type AutomationAnswer = 'allows' | 'refuses' | 'wouldPrompt' | 'notRunning' | 'otherError' | 'doesNotRun';
/** A fake macOS: each permission's answer, the osascript calls made, and the System Settings URLs opened. */
type FakeMac = { fullDiskAccess: boolean; accessibility: boolean; automation: AutomationAnswer; calls: string[][]; opened: string[]; run: RunProcess };

const AUTOMATION_ANSWERS: Record<Exclude<AutomationAnswer, 'doesNotRun'>, ProcessResult> = {
  allows: { status: 0, stdout: 'checked\n', stderr: '' },
  refuses: { status: 1, stdout: '', stderr: 'execution error: Not authorized to send Apple events to Messages. (-1743)\n' },
  wouldPrompt: { status: 1, stdout: '', stderr: 'execution error: Messages got an error: Not authorized. (-1744)\n' },
  notRunning: { status: 0, stdout: 'notRunning\n', stderr: '' },
  otherError: { status: 1, stdout: '', stderr: 'execution error: Messages got an error: Application isn’t running. (-600)\n' },
};

function fakeMac(): FakeMac {
  const mac: FakeMac = {
    fullDiskAccess: true,
    accessibility: true,
    automation: 'allows',
    calls: [],
    opened: [],
    run: async (command, args) => {
      mac.calls.push([command, ...args]);
      // The probe is the only command a check may run: never a send, never anything that launches Messages.
      if (command !== OSASCRIPT || args.length !== 2 || args[0] !== '-e' || args[1] !== AUTOMATION_PROBE_SCRIPT) throw new Error(`a permission check ran ${command}`);
      if (mac.automation === 'doesNotRun') throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      return AUTOMATION_ANSWERS[mac.automation];
    },
  };
  return mac;
}

/** The check's options on this fake Mac but for Full Disk Access (read from chat.db): its Accessibility and osascript stand-ins, and a short poll. */
function chatDbProbes(mac: FakeMac): PermissionCheckOptions {
  return { accessibility: () => mac.accessibility, run: mac.run, pollMs: POLL_MS };
}

/** The check's options on this fake Mac, Full Disk Access included. */
function probesOf(mac: FakeMac): PermissionCheckOptions {
  return { ...chatDbProbes(mac), fullDiskAccess: () => mac.fullDiskAccess };
}

/** A permission check on its own (no app), stopped at the end of the test. */
function permissionCheck(options: PermissionCheckOptions): PermissionCheck {
  const check = new PermissionCheck(options);
  onTestFinished(() => check.stop());
  return check;
}

/** A fresh temp folder, removed at the end of the test. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'daemon-permissions-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('with every permission allowed, opening the Permissions panel checks and lists all three as allowed; the menu shows nothing @TS001 @happyPath', { timeout: 60_000 }, async () => {
  // Given a Mac whose chat.db the app can read, Automation and Accessibility allowed, and the app linked.
  const mac = fakeMac();
  await clearCloudCopy();
  await withMacFixture(async ({ appOptions }) => {
    await withLaunchedApp(
      async (launched) => {
        await linkOwner(launched);

        // When the owner opens the Permissions panel.
        const stand = openedPopover([permissionsPanel(launched.app.permissions, (url) => void mac.opened.push(url))]);

        // Then its snapshot lists Full Disk Access, Automation for Messages and Accessibility, in that order, each allowed,
        // with when it was checked.
        await vi.waitFor(() => expect(permissionsSnapshot(stand)).toMatchObject({ state: 'loaded', checking: false, permissions: ALL_GRANTED }), { timeout: FOLLOW_MS });
        expect(Date.parse(permissionsSnapshot(stand)?.checkedAt ?? '')).not.toBeNaN();
        // And the Linked menu shows no permission line, and its icon stays solid.
        expect(statusSectionShown(launched.app).slice(2)).toEqual([]);
        expect([menuIconShown(launched.app), menuShown(launched.app).tooltip]).toEqual(['solid', LINKED_TOOLTIP]);
      },
      { ...appOptions, permissions: chatDbProbes(mac) },
    );
  });
});

test('each missing permission is shown missing and opens exactly its System Settings pane; anything else opens nothing @TS002 @happyPath', async () => {
  // Given chat.db unreadable (no Full Disk Access), Automation refused and Accessibility not trusted.
  const mac = fakeMac();
  mac.automation = 'refuses';
  mac.accessibility = false;
  const check = permissionCheck({ ...chatDbProbes(mac), messagesDir: join(await tempDir(), 'Messages') });
  const stand = openedPopover([permissionsPanel(check, (url) => void mac.opened.push(url))]);

  // Then the snapshot shows each one missing.
  await vi.waitFor(() => expect(permissionsSnapshot(stand)).toMatchObject({ checking: false, permissions: IDS.map((id) => ({ id, status: 'missing' })) }), { timeout: FOLLOW_MS });

  // When the owner chooses Open System Settings for each, exactly that permission's pane opens.
  for (const id of IDS) expect(await stand.intent(PERMISSIONS_CHANNELS.openSettings, { id })).toEqual({ ok: true });
  expect(mac.opened).toEqual([
    'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  ]);
  expect(IDS.map((id) => SETTINGS_URLS[id])).toEqual(mac.opened);

  // When the page asks for an unknown permission, or sends malformed input, it is refused and nothing opens.
  for (const input of [{ id: 'camera' }, { id: 'toString' }, 'fullDiskAccess', null, [], { id: ['automation'] }]) {
    expect(await stand.intent(PERMISSIONS_CHANNELS.openSettings, input)).toEqual(INTENT_REFUSED);
  }
  expect(mac.opened).toHaveLength(IDS.length);
});

test('the background poll never runs the Automation probe until Automation is seen allowed, and stops once it is not @TS003', async () => {
  // Given the background poll running with Messages allowing Automation.
  const mac = fakeMac();
  const check = permissionCheck(probesOf(mac));
  check.start();

  // Then several polls run without the Automation probe, which stays not checked.
  await pollsPass(check, 3);
  expect(mac.calls).toEqual([]);
  expect(statusOf(check, 'automation')).toBe('unknown');

  // When an explicit check runs, it probes once, with the fixed script only, and Automation is allowed.
  await check.check();
  expect(mac.calls).toEqual([[OSASCRIPT, '-e', AUTOMATION_PROBE_SCRIPT]]);
  expect(statusOf(check, 'automation')).toBe('granted');
  // And the probe tells Messages nothing unless it is already running: it never launches or activates it, nor sends.
  expect(AUTOMATION_PROBE_SCRIPT).toMatch(/^if application "Messages" is running then/);
  expect(AUTOMATION_PROBE_SCRIPT).not.toMatch(/\b(?:launch|activate|send|run)\b/);

  // Then the polls probe it while it is allowed, and catch a revoke within one poll.
  await vi.waitFor(() => expect(mac.calls.length).toBeGreaterThan(1), { timeout: FOLLOW_MS });
  mac.automation = 'refuses';
  await vi.waitFor(() => expect(statusOf(check, 'automation')).toBe('missing'), { timeout: FOLLOW_MS });
  // And once it is missing, the polls leave it alone (a probe could prompt).
  const probes = mac.calls.length;
  await pollsPass(check, 3);
  expect(mac.calls).toHaveLength(probes);
});

test('the Automation probe\'s outcomes map to allowed, missing, not checked, or the last known answer @TS003', async () => {
  const mac = fakeMac();
  const check = permissionCheck(probesOf(mac));
  const after = async (answer: AutomationAnswer) => {
    mac.automation = answer;
    await check.check();
    return statusOf(check, 'automation');
  };

  // Messages not running keeps the last known answer: not checked before any.
  expect(await after('notRunning')).toBe('unknown');
  expect(await after('allows')).toBe('granted');
  expect(await after('notRunning')).toBe('granted');
  expect(await after('refuses')).toBe('missing');
  expect(await after('notRunning')).toBe('missing');
  expect(await after('wouldPrompt')).toBe('missing');
  // Another AppleScript error, or osascript failing to run, is not an answer.
  expect(await after('otherError')).toBe('unknown');
  expect(await after('allows')).toBe('granted');
  expect(await after('doesNotRun')).toBe('unknown');
});

test('a permission lost while the app runs raises the menu-bar badge first, opening the Permissions panel; allowing it again clears it @TS005 @happyPath', { timeout: 60_000 }, async () => {
  // Given the app linked with every permission allowed, and the popover's controller with the Permissions panel.
  const mac = fakeMac();
  await withLinkedApp(mac, async ({ app }) => {
    const stand = popoverStandIn([permissionsPanel(app.permissions, () => {})]);
    await vi.waitFor(() => expect(app.permissions.view.permissions.find(({ id }) => id === 'accessibility')?.status).toBe('granted'), { timeout: FOLLOW_MS });

    // When Accessibility is revoked.
    mac.accessibility = false;

    // Then within a poll the icon is attention, the tooltip's first part says a permission was lost, and the first
    // attention line (which can be chosen) says so.
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('attention'), { timeout: FOLLOW_MS });
    expect(menuShown(app).tooltip).toBe(`${LINKED_TOOLTIP}, a permission was lost`);
    expect(statusSectionShown(app).slice(2)).toEqual([{ line: PERMISSION_LOST_LINE, canBeChosen: true }]);

    // When the owner chooses it, the popover opens and, once its page is ready, is told to select the Permissions panel.
    await chooseFromMenu(app, PERMISSION_LOST_LINE, undefined, stand.controller);
    const [window] = stand.windows;
    if (window === undefined) throw new Error('the popover did not open');
    window.ready();
    expect(window.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([PERMISSIONS_PANEL_ID]);

    // When Accessibility is allowed again, all of it clears.
    mac.accessibility = true;
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('solid'), { timeout: FOLLOW_MS });
    expect([statusSectionShown(app).slice(2), menuShown(app).tooltip]).toEqual([[], LINKED_TOOLTIP]);
  });
});

test('a lost permission comes before a sync error and a failed send @TS005', () => {
  const core = { permissions: { lost: true, noFullDiskAccess: false }, syncHealth: { lastSyncedAt: undefined, failing: true }, failedSends: { active: true } };
  expect(attentionOf(core).map(({ id }) => id)).toEqual(['permissionLost', 'syncError', 'failedSends']);
});

test('a permission missing since launch is shown missing but raises no badge @TS006', { timeout: 60_000 }, async () => {
  // Given the app linked with Accessibility never allowed in this run.
  const mac = fakeMac();
  mac.accessibility = false;
  await withLinkedApp(mac, async ({ app }) => {
    const stand = openedPopover([permissionsPanel(app.permissions, () => {})]);

    // Then the panel shows it missing.
    await vi.waitFor(() => expect(permissionsSnapshot(stand)?.permissions[2]).toEqual({ id: 'accessibility', status: 'missing' }), { timeout: FOLLOW_MS });
    // And after several polls there is no badge, line or lost permission.
    await pollsPass(app.permissions, 3);
    expect([app.permissions.lost, menuIconShown(app), statusSectionShown(app).slice(2), menuShown(app).tooltip]).toEqual([false, 'solid', [], LINKED_TOOLTIP]);
  });
});

test('Full Disk Access off comes first, in place of the retrying sync line it causes', () => {
  const core = { permissions: { lost: false, noFullDiskAccess: true }, syncHealth: { lastSyncedAt: undefined, failing: true }, failedSends: { active: true } };
  expect(attentionOf(core).map(({ id }) => id)).toEqual(['noFullDiskAccess', 'failedSends']);
});

test('Full Disk Access off since launch raises the badge with a line that names it and opens Permissions', { timeout: 60_000 }, async () => {
  // Given the app linked with Full Disk Access never allowed in this run.
  const mac = fakeMac();
  mac.fullDiskAccess = false;
  await withLinkedApp(mac, async ({ app }) => {
    // Then the menu names the missing permission, and nothing says it was lost.
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('attention'), { timeout: FOLLOW_MS });
    expect(app.permissions.lost).toBe(false);
    expect(statusSectionShown(app).slice(2)).toEqual([{ line: 'No Full Disk Access: messages can’t sync or send — Check Permissions…', canBeChosen: true }]);
    expect(menuShown(app).tooltip).toBe(`${LINKED_TOOLTIP}, no Full Disk Access`);

    // And allowing it clears the line.
    mac.fullDiskAccess = true;
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('solid'), { timeout: FOLLOW_MS });
    expect([statusSectionShown(app).slice(2), menuShown(app).tooltip]).toEqual([[], LINKED_TOOLTIP]);
  });
});

/** Runs the body with the app launched on this fake Mac (no message sync) and linked. */
function withLinkedApp(mac: FakeMac, body: (launched: LaunchedApp) => Promise<void>): Promise<void> {
  return withLaunchedApp(
    async (launched) => {
      await linkOwner(launched);
      await body(launched);
    },
    { permissions: probesOf(mac) },
  );
}

/** Resolves once this many more checks have finished. */
async function pollsPass(check: PermissionCheck, count: number): Promise<void> {
  let seen = 0;
  const stop = check.onChange(() => {
    if (!check.view.checking) seen += 1;
  });
  try {
    await vi.waitFor(() => expect(seen).toBeGreaterThanOrEqual(count), { timeout: FOLLOW_MS });
  } finally {
    stop();
  }
  await delay(0);
}

function statusOf(check: PermissionCheck, id: PermissionId): string | undefined {
  return check.view.permissions.find((permission) => permission.id === id)?.status;
}

function permissionsSnapshot(stand: PopoverStandIn): PermissionsSnapshot | undefined {
  return latestSnapshot(stand, PERMISSIONS_CHANNELS.snapshot) as PermissionsSnapshot | undefined;
}
