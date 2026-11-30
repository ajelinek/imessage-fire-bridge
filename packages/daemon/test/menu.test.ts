// F003 TSM004: the menu-bar menu for each state. The menu is pure (menu.ts), so each state's menu is built
// directly from its status, with recording intents standing in for main.ts's Electron wiring.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MenuItemConstructorOptions } from 'electron';
import { expect, test } from 'vitest';
import type { AppStatus } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { MENU_ICON_FILES, menuFor, type MenuIcon, type MenuIntents } from '../src/menu.js';

// Where main.ts loads the icons from: the package's assets folder (Electron's app path).
const ASSETS_DIR = join(import.meta.dirname, '..', 'assets');
// The template icon's canvas is 18pt: 18 px at @1x, 36 px at @2x.
const ICON_CANVAS_PT = 18;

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
    choose(items[2]);
    expect(chosen).toEqual([intent]);
    // And the menu ends with a separator and Quit with the shortcut ⌘Q.
    expectSeparatorThenQuit(items.slice(3));
    choose(items[4]);
    expect(chosen).toEqual([intent, 'quit']);
    // And the menu-bar tooltip names the status.
    expect(tooltip).toBe(`iMessage Fire Bridge: ${statusLine}`);
    // And the menu-bar icon is the outline envelope.
    expect(icon).toBe('outline');
    await expectTemplateIcon('outline');
  },
);

test('the menu for the "Linked" state names the bridge and offers no action besides Quit @TS008 @happyPath', async () => {
  // Given the app is in the "Linked" state for the emulator build, linked to the emulator bridge's host.
  const bridgeHost = bridgeTarget('emulator').baseUrl.host;
  const { intents, chosen } = recordingIntents();
  // When the owner opens the menu-bar menu.
  const { items, tooltip, icon } = menuFor({ state: 'linked', host: bridgeHost }, intents);

  // Then the first line reads "Linked" and the second names the bridge, and neither can be chosen.
  expect(items[0]).toMatchObject({ label: 'Linked', enabled: false });
  expect(items[1]).toMatchObject({ label: `Bridge: ${bridgeHost}`, enabled: false });
  // And the menu offers no action other than Quit with the shortcut ⌘Q, after a separator.
  expectSeparatorThenQuit(items.slice(2));
  choose(items[3]);
  expect(chosen).toEqual(['quit']);
  // And the menu-bar tooltip reads "iMessage Fire Bridge: Linked".
  expect(tooltip).toBe('iMessage Fire Bridge: Linked');
  // And the menu-bar icon is the solid envelope.
  expect(icon).toBe('solid');
  await expectTemplateIcon('solid');
});

/** Intents that record which one the owner chose, by name. */
function recordingIntents(): { intents: MenuIntents; chosen: (keyof MenuIntents)[] } {
  const chosen: (keyof MenuIntents)[] = [];
  const intents: MenuIntents = {
    quit: () => chosen.push('quit'),
    signIn: () => chosen.push('signIn'),
    reopenSignIn: () => chosen.push('reopenSignIn'),
  };
  return { intents, chosen };
}

function choose(item: MenuItemConstructorOptions | undefined): void {
  if (!item?.click) throw new Error(`the menu item "${item?.label}" cannot be chosen`);
  // Electron passes the item, window and event; the menu's handlers use none of them.
  (item.click as () => void)();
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
