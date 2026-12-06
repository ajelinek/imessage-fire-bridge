// F017 TS009: the tray popover's IPC replay and routing (D05 §6). Its main-side controller runs on stand-ins for
// Electron's window and ipcMain (popover-support.ts), with stand-in panels: main keeps the latest snapshot of each panel's
// channel and replays every channel's latest one each time the window's page loads (first open and any reload), sends a
// publish at once while the page is ready, and routes each intent to its panel only from the popover's own page. The
// sandboxed preload names the Pending Sends panel's channels itself, as the panel module exports them; F025 TS014 (tagged
// @F025-TS014): and the Settings panel's. F023 TS009 (tagged @F023-TS009): the popover opens on a requested panel, its
// page told once, when ready, by a select message that is never replayed; the preload names that channel too. F024: the
// preload names the Permissions panel's channels; F027: and the Health Check panel's; and Send History's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { HEALTH_CHECK_CHANNELS } from '../src/health-check-panel.js';
import { PENDING_SENDS_CHANNELS } from '../src/pending-sends-panel.js';
import { PERMISSIONS_CHANNELS } from '../src/permissions-panel.js';
import { POPOVER_SELECT_CHANNEL, type PopoverPanel } from '../src/popover-window.js';
import { SEND_HISTORY_CHANNELS } from '../src/send-history-panel.js';
import { SETTINGS_CHANNELS } from '../src/settings-panel.js';
import { popoverStandIn } from './popover-support.js';

const PRELOAD = join(import.meta.dirname, '..', 'src', 'popover-preload.cts');

/** A stand-in panel: its publish (once started), how often the popover opened it, and the inputs its intent got. */
type PanelStandIn = { panel: PopoverPanel; publish(snapshot: unknown): void; opens: number; inputs: unknown[] };

test('the popover keeps each panel\'s latest snapshot, replays it on every page load, and routes intents only from its own page @TS009', async () => {
  // Given two panels, one publishing before any window exists.
  const first = panelStandIn('first:snapshot', { 'first:do': (input) => ({ ok: true, message: `did ${String(input)}` }) });
  const second = panelStandIn('second:snapshot', {
    'second:fail': () => {
      throw new Error('handler failed with private input');
    },
  });
  const stand = popoverStandIn([first.panel, second.panel]);
  first.publish({ n: 1 });
  first.publish({ n: 2 });
  second.publish({ m: 1 });
  expect(stand.windows).toEqual([]);

  // When the owner opens the popover, one window is made, and each panel is told it opened.
  stand.controller.open();
  expect(stand.windows).toHaveLength(1);
  expect([first.opens, second.opens]).toEqual([1, 1]);
  const [window] = stand.windows;
  if (window === undefined) throw new Error('no window');
  // And nothing is sent before its page has loaded.
  expect(window.sent).toEqual([]);

  // Then once its page loads, main replays the latest snapshot of every channel (not every past one).
  window.ready();
  expect(window.sent).toEqual([
    { channel: 'first:snapshot', snapshot: { n: 2 } },
    { channel: 'second:snapshot', snapshot: { m: 1 } },
  ]);

  // And a publish while it is ready is sent at once.
  first.publish({ n: 3 });
  expect(window.snapshots('first:snapshot')).toEqual([{ n: 2 }, { n: 3 }]);

  // And a reload replays the latest of every channel again.
  window.ready();
  expect(window.sent.slice(-2)).toEqual([
    { channel: 'first:snapshot', snapshot: { n: 3 } },
    { channel: 'second:snapshot', snapshot: { m: 1 } },
  ]);

  // When the owner opens it again while it is open, the same window is shown and each panel told again.
  stand.controller.open();
  expect([stand.windows.length, window.shown, first.opens, second.opens]).toEqual([1, 1, 2, 2]);

  // Then an intent from its page reaches its panel and answers the panel's answer.
  expect(await stand.intent('first:do', 'it')).toEqual({ ok: true, message: 'did it' });
  expect(first.inputs).toEqual(['it']);
  // And one from any other sender is refused with the generic answer and never reaches the panel.
  const refused = await stand.intent('first:do', 'other', {});
  expect(refused).toEqual({ ok: false, message: expect.any(String) });
  expect(first.inputs).toEqual(['it']);
  // And a handler that throws answers the same generic message, quoting nothing of the error.
  expect(await stand.intent('second:fail', 'x')).toEqual(refused);

  // When the window closes, it is forgotten: an intent from its page is refused, and nothing more is sent to it.
  window.close();
  expect(await stand.intent('first:do', 'late', window.sender)).toEqual(refused);
  first.publish({ n: 4 });
  expect(window.snapshots('first:snapshot')).toEqual([{ n: 2 }, { n: 3 }, { n: 3 }]);

  // Then the next open makes a new window, which gets the replay once its page loads.
  stand.controller.open();
  expect(stand.windows).toHaveLength(2);
  stand.windows[1]?.ready();
  expect(stand.windows[1]?.sent).toEqual([
    { channel: 'first:snapshot', snapshot: { n: 4 } },
    { channel: 'second:snapshot', snapshot: { m: 1 } },
  ]);
});

test('the popover opens on a requested panel: one select message once its page is ready, never replayed @F023-TS009', () => {
  // Given the popover's controller with a panel that has published.
  const first = panelStandIn('first:snapshot', {});
  const stand = popoverStandIn([first.panel]);
  first.publish({ n: 1 });

  // When the owner opens it on the History panel, nothing is sent before its page has loaded.
  stand.controller.open('send-history');
  const [window] = stand.windows;
  if (window === undefined) throw new Error('no window');
  expect(window.sent).toEqual([]);

  // Then once its page loads it gets the snapshots, then exactly one select message naming the panel.
  window.ready();
  expect(window.sent).toEqual([
    { channel: 'first:snapshot', snapshot: { n: 1 } },
    { channel: POPOVER_SELECT_CHANNEL, snapshot: 'send-history' },
  ]);

  // And a reload replays the snapshots but not the select.
  window.ready();
  expect(window.snapshots(POPOVER_SELECT_CHANNEL)).toEqual(['send-history']);

  // When it is opened again with no panel, no select is sent; with one, while its page is ready, one at once.
  stand.controller.open();
  expect(window.snapshots(POPOVER_SELECT_CHANNEL)).toEqual(['send-history']);
  stand.controller.open('permissions');
  expect(window.snapshots(POPOVER_SELECT_CHANNEL)).toEqual(['send-history', 'permissions']);

  // And a new window opened with no panel is sent no select.
  window.close();
  stand.controller.open();
  stand.windows[1]?.ready();
  expect(stand.windows[1]?.snapshots(POPOVER_SELECT_CHANNEL)).toEqual([]);
});

test('the popover\'s preload names the select channel @F023-TS009', () => {
  expect(readFileSync(PRELOAD, 'utf8')).toContain(`'${POPOVER_SELECT_CHANNEL}'`);
});

test.each([
  { panel: 'Pending Sends', channels: PENDING_SENDS_CHANNELS },
  { panel: 'Settings', channels: SETTINGS_CHANNELS },
  { panel: 'Permissions', channels: PERMISSIONS_CHANNELS },
  { panel: 'Health Check', channels: HEALTH_CHECK_CHANNELS },
  { panel: 'Send History', channels: SEND_HISTORY_CHANNELS },
])('the popover\'s preload names the $panel panel\'s channels @TS009 @F025-TS014', ({ channels }) => {
  const preload = readFileSync(PRELOAD, 'utf8');
  expect(Object.values(channels).filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});

/** A panel on this snapshot channel whose intents are these handlers, recording each input they get. */
function panelStandIn(snapshotChannel: string, handlers: Record<string, (input: unknown) => unknown>): PanelStandIn {
  let started: ((snapshot: unknown) => void) | undefined;
  const stand: PanelStandIn = {
    panel: {
      snapshotChannel,
      intents: Object.fromEntries(
        Object.entries(handlers).map(([channel, handler]) => [
          channel,
          (input: unknown) => {
            stand.inputs.push(input);
            return handler(input);
          },
        ]),
      ),
      start: (publish) => {
        started = publish;
      },
      opened: () => {
        stand.opens += 1;
      },
    },
    publish: (snapshot) => {
      if (started === undefined) throw new Error('the panel was not started');
      started(snapshot);
    },
    opens: 0,
    inputs: [],
  };
  return stand;
}
