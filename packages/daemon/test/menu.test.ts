// F003 TSM004: the menu-bar menu for each state. The menu is pure (menu.ts), so each state's menu is built
// directly from its status, with recording intents standing in for main.ts's Electron wiring. F004's Connected Apps
// section and (F007, Q-S1 A) the cloud-copy section, with the cloud copy up to date, are in each Linked menu; outside
// Linked, only an unfinished rebuild adds a line (F007 TS014). F017: each Linked menu offers "Open Bridge Panel…" right
// after the "Bridge: <host>" line. F019: and "Pause All Sends" right after it, a checkbox checked while sending is paused,
// which asks for the opposite state; outside Linked there is none (TS010). F023 (tagged @F023-TS###): while linked, given
// the status, a status section after "Pause All Sends" (when it last synced, the counts, a line per attention source),
// the attention icon while a source is active and a tooltip naming each part; outside Linked none of it.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { expect, test } from 'vitest';
import type { AppStatus } from '../src/app.js';
import { MENU_ICON_FILES, menuFor, type MenuIcon, type MenuIntents } from '../src/menu.js';
import type { ConnectedAppsView } from '../src/connected-apps.js';
import type { CloudCopyView } from '../src/history-state.js';
import type { StatusSection } from '../src/status-menu.js';
import type { AttentionSource, StatusView } from '../src/status-view.js';
import { clickMenuItem, LINKED_HOST, MENU_DATES, menuLines, PAUSE_ITEM, POPOVER_ITEM, RESUMES_WHEN_LINKED, shortDate, shortTime, UP_TO_DATE_LINES, type MenuLine } from './support.js';

// Where main.ts loads the icons from: the package's assets folder (Electron's app path).
const ASSETS_DIR = join(import.meta.dirname, '..', 'assets');
// The template icon's canvas is 18pt: 18 px at @1x, 36 px at @2x.
const ICON_CANVAS_PT = 18;
// The cloud copy up to date (F007), and the lines the Linked menu then shows after "Bridge: <host>": "Open Bridge
// Panel…" (F017), "Pause All Sends" unchecked (F019), then a separator and the cloud-copy section.
const UP_TO_DATE: CloudCopyView = { kind: 'upToDate' };
const LINKED_LINES = [{ line: POPOVER_ITEM, canBeChosen: true }, { line: PAUSE_ITEM, canBeChosen: true, selected: false }, { line: '(separator)' }, ...UP_TO_DATE_LINES];
// F023: the Linked status, the time now the status section's dates are read against, and both attention sources.
const LINKED: AppStatus = { state: 'linked', host: LINKED_HOST };
const STATUS_NOW = Date.UTC(2026, 11, 5, 18);
const BOTH_SOURCES: AttentionSource[] = [{ id: 'syncError' }, { id: 'failedSends' }];

test.each([
  {
    state: 'Signed out',
    status: { state: 'signedOut' },
    statusLine: 'Signed out',
    detailLine: 'Sign in to link this Mac to the bridge.',
    action: 'Sign In…',
    intent: 'signIn',
  },
  {
    state: 'Signing in',
    status: { state: 'signingIn' },
    statusLine: 'Signing in…',
    detailLine: 'Finish in your browser.',
    action: 'Open Sign-In Page Again…',
    intent: 'reopenSignIn',
  },
] satisfies { state: string; status: AppStatus; statusLine: string; detailLine: string; action: string; intent: keyof MenuIntents }[])(
  'the menu for the "$state" state shows its status, detail and action, then Quit @TS007 @happyPath',
  async ({ status, statusLine, detailLine, action, intent }) => {
    // Given the app is in the state; when the owner opens the menu-bar menu.
    const { intents, chosen } = recordingIntents();
    const { items, tooltip, icon } = menuFor(status, intents);

    // Then the first two lines read the status and the detail, and neither can be chosen.
    expect(items[0]).toMatchObject({ label: statusLine, enabled: false });
    expect(items[1]).toMatchObject({ label: detailLine, enabled: false });
    // And the menu offers the state's action, which does what it says.
    expect(items[2]?.label).toBe(action);
    clickMenuItem(items[2]);
    expect(chosen).toEqual([intent]);
    // And the menu ends with a separator and Quit with the shortcut ⌘Q.
    expectSeparatorThenQuit(items.slice(3));
    clickMenuItem(items[4]);
    expect(chosen).toEqual([intent, 'quit']);
    // And the menu-bar tooltip names the status.
    expect(tooltip).toBe(`iMessage Fire Bridge: ${statusLine}`);
    // And the menu-bar icon is the outline envelope.
    expect(icon).toBe('outline');
    await expectTemplateIcon('outline');
  },
);

test('the menu for the "Linked" state names the bridge and offers no action besides the panel and Quit @TS008 @happyPath', async () => {
  // Given the app is in the "Linked" state for the emulator build, linked to the emulator bridge's host, with the cloud
  // copy up to date.
  const { intents, chosen } = recordingIntents();
  // When the owner opens the menu-bar menu.
  const { items, tooltip, icon } = menuFor({ state: 'linked', host: LINKED_HOST }, intents, { cloudCopy: UP_TO_DATE });

  // Then the first line reads "Linked" and the second names the bridge, and neither can be chosen.
  expect(items[0]).toMatchObject({ label: 'Linked', enabled: false });
  expect(items[1]).toMatchObject({ label: `Bridge: ${LINKED_HOST}`, enabled: false });
  // And besides "Open Bridge Panel…" (F017), which opens the tray popover, "Pause All Sends" (F019), the cloud-copy
  // section (F007) and the Connected Apps section (F004) the menu offers no action other than Quit with the shortcut ⌘Q,
  // after a separator.
  expect(menuLines(items.slice(2, -2))).toEqual(LINKED_LINES);
  clickMenuItem(items[2]);
  clickMenuItem(items[3]);
  expectSeparatorThenQuit(items.slice(-2));
  clickMenuItem(items.at(-1));
  expect(chosen).toEqual(['openPopover', 'setSendsPaused', 'quit']);
  // And the menu-bar tooltip reads "iMessage Fire Bridge: Linked".
  expect(tooltip).toBe('iMessage Fire Bridge: Linked');
  // And the menu-bar icon is the solid envelope.
  expect(icon).toBe('solid');
  await expectTemplateIcon('solid');
});

test.each([
  {
    state: 'Signed out after the bridge ended it',
    status: { state: 'signedOut', reason: 'bridgeEnded' },
    statusLine: 'Signed out',
    detailLine: 'The bridge ended this sign-in.',
    offer: [{ label: 'Sign In…', intent: 'signIn' }],
    icon: 'outline',
  },
  {
    state: 'Bridge unreachable',
    status: { state: 'bridgeUnreachable' },
    statusLine: 'Needs attention: bridge unreachable',
    detailLine: 'Retrying on its own.',
    offer: [],
    icon: 'attention',
  },
  {
    state: 'Network down',
    status: { state: 'networkDown' },
    statusLine: 'Needs attention: network down',
    detailLine: 'Retrying when the network is back.',
    offer: [],
    icon: 'attention',
  },
  {
    state: 'App older (app API v1, bridge API v2)',
    status: { state: 'apiMismatch', appVersion: 1, bridgeVersion: 2 },
    statusLine: 'Needs attention: update the app',
    detailLine: 'App API v1, bridge API v2.',
    offer: [],
    icon: 'attention',
  },
  {
    state: 'Bridge older (app API v2, bridge API v1)',
    status: { state: 'apiMismatch', appVersion: 2, bridgeVersion: 1 },
    statusLine: 'Needs attention: redeploy the bridge',
    detailLine: 'App API v2, bridge API v1.',
    offer: [],
    icon: 'attention',
  },
  {
    state: 'Keychain locked',
    status: { state: 'keychainLocked' },
    statusLine: 'Needs attention: keychain locked',
    detailLine: 'Enter the keychain password when macOS asks.',
    offer: [{ label: 'Unlock Keychain…', intent: 'unlockKeychain' }],
    icon: 'attention',
  },
] satisfies {
  state: string;
  status: AppStatus;
  statusLine: string;
  detailLine: string;
  offer: { label: string; intent: keyof MenuIntents }[];
  icon: MenuIcon;
}[])('the menu for the "$state" state shows its status and detail, offers its action if any, then Quit @TS015 @errorPath', async ({
  status,
  statusLine,
  detailLine,
  offer,
  icon: expectedIcon,
}) => {
  // Given the app is in the state; when the owner opens the menu-bar menu.
  const { intents, chosen } = recordingIntents();
  const { items, tooltip, icon } = menuFor(status, intents);

  // Then the first two lines read the status and the detail, and neither can be chosen.
  expect(items[0]).toMatchObject({ label: statusLine, enabled: false });
  expect(items[1]).toMatchObject({ label: detailLine, enabled: false });
  // And between them and the separator the menu offers the state's action, which does what it says, or none.
  const offered = items.slice(2, -2);
  expect(offered.map(({ label }) => label)).toEqual(offer.map(({ label }) => label));
  for (const item of offered) clickMenuItem(item);
  expect(chosen).toEqual(offer.map(({ intent }) => intent));
  // And the menu ends with a separator and Quit with the shortcut ⌘Q.
  expectSeparatorThenQuit(items.slice(-2));
  clickMenuItem(items.at(-1));
  expect(chosen.at(-1)).toBe('quit');
  // And the menu-bar tooltip names the status.
  expect(tooltip).toBe(`iMessage Fire Bridge: ${statusLine}`);
  // And the menu-bar icon is the state's envelope.
  expect(icon).toBe(expectedIcon);
  await expectTemplateIcon(expectedIcon);
});

test.each([
  { state: 'the first fetch is not back yet', view: { kind: 'loading' }, rows: ['Loading…'] },
  { state: 'the list is empty', view: { kind: 'loaded', apps: [] }, rows: ['No connected apps'] },
  { state: 'the first fetch failed', view: { kind: 'failed' }, rows: ['Couldn’t load connected apps'] },
] satisfies { state: string; view: ConnectedAppsView; rows: string[] }[])(
  'the Linked menu\'s Connected Apps section shows one line that cannot be chosen when $state @TS001',
  ({ view, rows }) => {
    // Given the app is linked, with the cloud copy up to date, and its connected-apps list is in this state; when the
    // owner opens the menu.
    const { intents } = recordingIntents();
    const { items } = menuFor({ state: 'linked', host: LINKED_HOST }, intents, { connectedApps: { view, nowMs: Date.now(), ...MENU_DATES }, cloudCopy: UP_TO_DATE });

    // Then after the status and detail lines come "Open Bridge Panel…" (F017), "Pause All Sends" (F019) and the
    // cloud-copy section (F007), then a separator, the "Connected Apps" label, the state's line, then Quit.
    expect(menuLines(items)).toEqual([
      { line: 'Linked', canBeChosen: false },
      { line: `Bridge: ${LINKED_HOST}`, canBeChosen: false },
      ...LINKED_LINES,
      { line: '(separator)' },
      { line: 'Connected Apps', canBeChosen: false },
      ...rows.map((line) => ({ line, canBeChosen: false })),
      { line: '(separator)' },
      { line: 'Quit iMessage Fire Bridge', canBeChosen: true, shortcut: 'Command+Q' },
    ]);
  },
);

test('a refresh that fails keeps the listed apps, then says it couldn\'t refresh @TS001', () => {
  // Given the app is linked, listed one app used 3 hours ago, and its latest refresh of the list failed.
  const nowMs = Date.UTC(2026, 10, 30, 12);
  const app = { id: 'a'.repeat(64), name: 'Claude', lastUsedAt: nowMs - 3 * 60 * 60 * 1_000, connectedAt: Date.UTC(2025, 10, 3), isThisCaller: false };
  const view: ConnectedAppsView = { kind: 'loaded', apps: [app], refreshFailed: true };

  // When the owner opens the menu (with the cloud copy up to date).
  const { items } = menuFor({ state: 'linked', host: LINKED_HOST }, recordingIntents().intents, { connectedApps: { view, nowMs, ...MENU_DATES }, cloudCopy: UP_TO_DATE });

  // Then, after "Open Bridge Panel…" (F017), "Pause All Sends" (F019), the cloud-copy section (F007) and a separator,
  // the app's row is still there, with its submenu, and a line that cannot be chosen says the refresh failed.
  expect(menuLines(items).slice(2, 2 + LINKED_LINES.length)).toEqual(LINKED_LINES);
  expect(menuLines(items).slice(3 + LINKED_LINES.length, -2)).toEqual([
    { line: 'Connected Apps', canBeChosen: false },
    {
      line: 'Claude — used 3 hours ago',
      canBeChosen: true,
      submenu: [{ line: 'Connected Nov 3, 2025', canBeChosen: false }, { line: '(separator)' }, { line: 'Revoke…', canBeChosen: true }],
    },
    { line: 'Couldn’t refresh connected apps', canBeChosen: false },
  ]);
});

test.each([
  { status: { state: 'signedOut' } },
  { status: { state: 'signingIn' } },
  { status: { state: 'networkDown' } },
  { status: { state: 'apiMismatch', appVersion: 1, bridgeVersion: 2 } },
] satisfies { status: AppStatus }[])('outside Linked the menu for $status.state is exactly F003\'s, with no Connected Apps section @TS001', ({ status }) => {
  // Given the app is not linked, whatever list and cloud copy (F007) it last held; when the owner opens the menu.
  const { intents } = recordingIntents();
  const view: ConnectedAppsView = { kind: 'loaded', apps: [] };
  const withSection = menuFor(status, intents, { connectedApps: { view, nowMs: Date.now(), ...MENU_DATES }, cloudCopy: UP_TO_DATE });
  const f003 = menuFor(status, intents);

  // Then it reads exactly as the F003 menu for that state.
  expect(menuLines(withSection.items)).toEqual(menuLines(f003.items));
  expect([withSection.tooltip, withSection.icon]).toEqual([f003.tooltip, f003.icon]);
});

test.each([
  {
    state: 'signed out',
    status: { state: 'signedOut', reason: 'bridgeEnded' },
    linesBefore: [
      { line: 'Signed out', canBeChosen: false },
      { line: 'The bridge ended this sign-in.', canBeChosen: false },
      { line: 'Sign In…', canBeChosen: true },
    ],
    icon: 'outline',
  },
  {
    state: 'at the redeploy status',
    status: { state: 'apiMismatch', appVersion: 4, bridgeVersion: 3 },
    linesBefore: [
      { line: 'Needs attention: redeploy the bridge', canBeChosen: false },
      { line: 'App API v4, bridge API v3.', canBeChosen: false },
    ],
    icon: 'attention',
  },
] satisfies { state: string; status: AppStatus; linesBefore: MenuLine[]; icon: MenuIcon }[])(
  'while $state with a rebuild unfinished, the menu says it resumes when linked, right after the state\'s lines, and keeps the state\'s icon and tooltip @TS014 @errorPath',
  ({ status, linesBefore, icon }) => {
    // Given the app is not linked, with a rebuild unfinished (F007); when the owner opens the menu.
    const view: ConnectedAppsView = { kind: 'loaded', apps: [] };
    const menu = menuFor(status, recordingIntents().intents, { connectedApps: { view, nowMs: Date.now(), ...MENU_DATES }, cloudCopy: { kind: 'unfinished' } });

    // Then the line right after the state's action (or its detail line) reads "Rebuild unfinished: resumes when
    // linked" and cannot be chosen, and a separator follows it; no other cloud-copy line, no "Rebuild Cloud Copy…" and
    // no "Rebuild Schedule".
    expect(menuLines(menu.items)).toEqual([
      ...linesBefore,
      { line: RESUMES_WHEN_LINKED, canBeChosen: false },
      { line: '(separator)' },
      { line: 'Quit iMessage Fire Bridge', canBeChosen: true, shortcut: 'Command+Q' },
    ]);
    // And the menu-bar tooltip and icon are the state's own.
    expect([menu.tooltip, menu.icon]).toEqual([`iMessage Fire Bridge: ${linesBefore[0]?.line}`, icon]);
  },
);

test.each([
  { state: 'not paused (or not known)', sendsPaused: undefined, checked: false, asks: true },
  { state: 'not paused', sendsPaused: false, checked: false, asks: true },
  { state: 'paused', sendsPaused: true, checked: true, asks: false },
])('while linked and $state, "Pause All Sends" follows "Open Bridge Panel…", checked $checked, and asks for the opposite @TS010', ({ sendsPaused, checked, asks }) => {
  // Given the app is linked; when the owner opens the menu.
  const { intents, pauses } = recordingIntents();
  const { items } = menuFor({ state: 'linked', host: LINKED_HOST }, intents, { cloudCopy: UP_TO_DATE, sendsPaused });

  // Then right after "Open Bridge Panel…" comes the "Pause All Sends" checkbox, checked only while paused.
  expect(items[2]?.label).toBe(POPOVER_ITEM);
  expect(items[3]).toMatchObject({ label: PAUSE_ITEM, type: 'checkbox', checked });
  // And choosing it asks for the opposite of the state shown.
  clickMenuItem(items[3]);
  expect(pauses).toEqual([asks]);
});

test.each([
  { status: { state: 'signedOut' } },
  { status: { state: 'signingIn' } },
  { status: { state: 'bridgeUnreachable' } },
  { status: { state: 'keychainLocked' } },
  { status: { state: 'apiMismatch', appVersion: 1, bridgeVersion: 2 } },
] satisfies { status: AppStatus }[])('outside Linked ($status.state) the menu offers no "Pause All Sends" @TS010', ({ status }) => {
  const { items } = menuFor(status, recordingIntents().intents, { cloudCopy: UP_TO_DATE, sendsPaused: true });

  expect(items.map(({ label }) => label)).not.toContain(PAUSE_ITEM);
});

test.each([
  { when: 'before the first sync pass', lastSyncAt: undefined, line: 'Not synced yet' },
  { when: 'it last synced today', lastSyncAt: Date.UTC(2026, 11, 5, 15, 42), line: `Last synced ${shortTime(Date.UTC(2026, 11, 5, 15, 42))}` },
  {
    when: 'it last synced another day',
    lastSyncAt: Date.UTC(2026, 11, 4, 15, 42),
    line: `Last synced ${shortDate(Date.UTC(2026, 11, 4), STATUS_NOW)}, ${shortTime(Date.UTC(2026, 11, 4, 15, 42))}`,
  },
  {
    when: 'it last synced another year',
    lastSyncAt: Date.UTC(2025, 11, 4, 15, 42),
    line: `Last synced ${shortDate(Date.UTC(2025, 11, 4), STATUS_NOW)}, ${shortTime(Date.UTC(2025, 11, 4, 15, 42))}`,
  },
])('the Linked menu\'s status section says when it last synced ($when), and the counts @F023-TS003', ({ lastSyncAt, line }) => {
  // Given the app is linked with two sends pending and one scheduled; when the owner opens the menu.
  const { items, tooltip, icon } = menuFor(LINKED, recordingIntents().intents, { cloudCopy: UP_TO_DATE, status: statusSection({ lastSyncAt, pending: 2, scheduled: 1 }) });

  // Then right after "Pause All Sends" a separator, then the last-synced line and the counts line, neither of which can
  // be chosen, then the cloud-copy section as before.
  expect(menuLines(items).slice(2)).toEqual([
    ...LINKED_LINES.slice(0, 2),
    { line: '(separator)' },
    { line, canBeChosen: false },
    { line: '2 pending · 1 scheduled', canBeChosen: false },
    ...LINKED_LINES.slice(2),
    { line: '(separator)' },
    { line: 'Quit iMessage Fire Bridge', canBeChosen: true, shortcut: 'Command+Q' },
  ]);
  // And with no attention source and not paused, the icon and tooltip are as before.
  expect([tooltip, icon]).toEqual(['iMessage Fire Bridge: Linked', 'solid']);
});

test.each([
  { status: { state: 'signedOut' } },
  { status: { state: 'signingIn' } },
  { status: { state: 'bridgeUnreachable' } },
  { status: { state: 'networkDown' } },
  { status: { state: 'keychainLocked' } },
  { status: { state: 'apiMismatch', appVersion: 1, bridgeVersion: 2 } },
] satisfies { status: AppStatus }[])('outside Linked ($status.state) nothing of the status shows, even with attention sources @F023-TS008', ({ status }) => {
  // Given the app is not linked, whatever status, attention sources and pause it last held; when the owner opens the menu.
  const { intents } = recordingIntents();
  const withStatus = menuFor(status, intents, { cloudCopy: UP_TO_DATE, sendsPaused: true, status: statusSection({ attention: BOTH_SOURCES, paused: true }) });
  const before = menuFor(status, intents, { cloudCopy: UP_TO_DATE });

  // Then its lines, tooltip and icon are exactly as before.
  expect(menuLines(withStatus.items)).toEqual(menuLines(before.items));
  expect([withStatus.tooltip, withStatus.icon]).toEqual([before.tooltip, before.icon]);
});

test.each([
  { with: 'both sources', cloudCopy: UP_TO_DATE, sendsPaused: false, tooltip: 'iMessage Fire Bridge: Linked, messages aren’t syncing, a send failed' },
  {
    with: 'both sources and a rebuild recommended',
    cloudCopy: { kind: 'upToDate', rebuildRecommended: true },
    sendsPaused: false,
    tooltip: 'iMessage Fire Bridge: Linked, messages aren’t syncing, a send failed, rebuild recommended',
  },
  {
    with: 'both sources and sending paused',
    cloudCopy: UP_TO_DATE,
    sendsPaused: true,
    tooltip: 'iMessage Fire Bridge: Linked, messages aren’t syncing, a send failed, sending paused',
  },
] satisfies { with: string; cloudCopy: CloudCopyView; sendsPaused: boolean; tooltip: string }[])(
  'while linked with $with, the menu shows a line per source in order, the attention icon and a tooltip naming each @F023-TS008',
  ({ cloudCopy, sendsPaused, tooltip: expectedTooltip }) => {
    // Given the app is linked, sync failing and a failed send unseen; when the owner opens the menu.
    const { intents, chosen, popovers } = recordingIntents();
    const { items, tooltip, icon } = menuFor(LINKED, intents, { cloudCopy, sendsPaused, status: statusSection({ attention: BOTH_SOURCES }) });

    // Then after the counts line come the sync line, which cannot be chosen, then the failed-send line, which can.
    const lines = menuLines(items);
    const counts = lines.findIndex(({ line }) => line === '0 pending · 0 scheduled');
    expect(lines.slice(counts + 1, counts + 4)).toEqual([
      { line: 'Messages aren’t syncing; retrying on its own', canBeChosen: false },
      { line: 'A send failed — Show in History…', canBeChosen: true },
      { line: '(separator)' },
    ]);
    // And the icon is the attention envelope, and the tooltip names each part in order.
    expect([tooltip, icon]).toEqual([expectedTooltip, 'attention']);
    // And choosing the failed-send line opens the popover on the History panel.
    clickMenuItem(items.find(({ label }) => label === 'A send failed — Show in History…'));
    expect([chosen, popovers]).toEqual([['openPopover'], ['send-history']]);
  },
);

test('while linked and paused with no attention source, the tooltip says sending is paused and the icon stays solid @F023-TS008', () => {
  const { tooltip, icon } = menuFor(LINKED, recordingIntents().intents, { cloudCopy: UP_TO_DATE, sendsPaused: true, status: statusSection({ paused: true }) });

  expect([tooltip, icon]).toEqual(['iMessage Fire Bridge: Linked, sending paused', 'solid']);
});

/** The Linked menu's status section (F023): healthy and not paused, nothing pending, last synced just now, unless given. */
function statusSection(view: Partial<StatusView> = {}): StatusSection {
  return { lastSyncAt: STATUS_NOW, pending: 0, scheduled: 0, paused: false, attention: [], ...view, nowMs: STATUS_NOW, ...MENU_DATES };
}

/** Intents that record which one the owner chose, by name, each pause asked for (F019) and each popover panel asked for (F023). */
function recordingIntents(): { intents: MenuIntents; chosen: (keyof MenuIntents)[]; pauses: boolean[]; popovers: (string | undefined)[] } {
  const chosen: (keyof MenuIntents)[] = [];
  const pauses: boolean[] = [];
  const popovers: (string | undefined)[] = [];
  const intents: MenuIntents = {
    quit: () => chosen.push('quit'),
    signIn: () => chosen.push('signIn'),
    reopenSignIn: () => chosen.push('reopenSignIn'),
    unlockKeychain: () => chosen.push('unlockKeychain'),
    revoke: () => chosen.push('revoke'),
    rebuild: () => chosen.push('rebuild'),
    setRebuildSchedule: () => chosen.push('setRebuildSchedule'),
    openCaptioning: () => chosen.push('openCaptioning'),
    openPopover: (panelId) => {
      chosen.push('openPopover');
      popovers.push(panelId);
    },
    setSendsPaused: (paused) => {
      chosen.push('setSendsPaused');
      pauses.push(paused);
    },
  };
  return { intents, chosen, pauses, popovers };
}

/** The menu's tail is exactly a separator, then Quit with the shortcut ⌘Q. */
function expectSeparatorThenQuit(tail: MenuItemConstructorOptions[]): void {
  expect(tail.map(({ type, label, accelerator }) => ({ type, label, accelerator }))).toEqual([
    { type: 'separator', label: undefined, accelerator: undefined },
    { type: undefined, label: 'Quit iMessage Fire Bridge', accelerator: 'Command+Q' },
  ]);
}

/** The icon's files are a template image (Template suffix) at @1x and @2x on the 18pt canvas. */
async function expectTemplateIcon(icon: MenuIcon): Promise<void> {
  const file = MENU_ICON_FILES[icon];
  expect(file).toMatch(/Template\.png$/);
  expect(await pngSize(file)).toEqual({ width: ICON_CANVAS_PT, height: ICON_CANVAS_PT });
  expect(await pngSize(file.replace(/\.png$/, '@2x.png'))).toEqual({ width: 2 * ICON_CANVAS_PT, height: 2 * ICON_CANVAS_PT });
}

/** The pixel size in a PNG's IHDR chunk: width and height are the big-endian words at bytes 16 and 20. */
async function pngSize(fileName: string): Promise<{ width: number; height: number }> {
  const png = await readFile(join(ASSETS_DIR, fileName));
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}
