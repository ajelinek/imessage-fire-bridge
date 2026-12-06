// F025 TS010-TS013 (Mac side): the tray popover's Settings panel, on the emulator bridge with a fixture Mac and a
// Messages stand-in (send-support.ts); the popover's controller runs on window and IPC stand-ins (popover-support.ts)
// with the real panel on the linked app, and keep-awake (keep-awake.ts) on a stand-in power blocker. Its snapshot is the
// bridge's own settings (settings.get) with the supported phone regions; the owner's save reaches the bridge through the
// app with only the fields given, and a refusal reaches the owner as the bridge's message, field by field. A save of the
// wrong shape, or from another sender, never reaches the bridge. Keep-awake follows the bridge's setting and the
// pending sends, and once the app is signed out the panel says it is not linked and nothing is held.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { localOfInstant } from '../../function/src/local-time.js';
import type { OwnerSettings } from '../../function/src/settings.js';
import { ASKED_BY_OWNER, connectAsOwner, deleteClientRecord, deleteOutboxDocument, readToolAs, recordingFetch, requestTrpc, writeSendSettings } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { KeepAwake } from '../src/keep-awake.js';
import { SETTINGS_CHANNELS, settingsPanel, type SettingsSnapshot } from '../src/settings-panel.js';
import { latestSnapshot as latestOn, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { queueSend, sendStatus, withSendingApp } from './send-support.js';
import { chooseFromMenu, EMULATOR_TOKEN_LIFETIME_S, JANE, POPOVER_ITEM, registeredClientId, waitForMenuLines } from './support.js';

const UTC = 'UTC';
const HOUR_MS = 60 * 60 * 1_000;
// How long a snapshot (or keep-awake) takes to follow a change at the bridge.
const SNAPSHOT_WAIT_MS = 10_000;
// The app signs out within one access-token lifetime of its registration being deleted, and a little more.
const SIGN_OUT_WAIT_MS = 3 * EMULATOR_TOKEN_LIFETIME_S * 1_000;
// How long after a refused save the test looks for a bridge call that should not have been made.
const NO_CALL_MS = 300;

/** A stand-in power blocker: each start and stop, in order, and the assertions held now. */
type PowerStandIn = { calls: string[]; held: Set<number>; blocker: { start(): number; stop(id: number): void } };

test('the owner opens the popover from the Linked menu and sees the bridge\'s settings and the supported regions @TS010 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    // Given the bridge holds a retry limit of 9.
    await useBridgeSettings({ maxAttempts: 9 });

    // When the owner chooses "Open Bridge Panel…" from the Linked menu, and its page is ready.
    const { stand } = settingsPopover(app);
    await chooseFromMenu(app, POPOVER_ITEM, undefined, stand.controller);
    stand.windows[0]?.ready();

    // Then the Settings snapshot is the bridge's settings, with the regions and their calling codes.
    const shown = await snapshotIsBridgeSettings(stand, token);
    expect(shown.maxAttempts).toBe(9);
    const snapshot = latestSnapshot(stand);
    if (snapshot?.state !== 'loaded') throw new Error('the settings are not loaded');
    expect(snapshot.regions).toEqual(expect.arrayContaining([{ code: 'US', callingCode: '1' }, { code: 'GB', callingCode: '44' }]));
  }),
);

test('the owner changes settings from the panel; the bridge stores them and the next send is read in the new region @TS011 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    // Given the popover open on the bridge's default settings.
    await useBridgeSettings({});
    const { stand } = openSettings(app);
    await snapshotIsBridgeSettings(stand, token);

    // When the owner saves a retry limit of 6, SMS after 3, and the United Kingdom as the default region.
    const saved = await stand.intent(SETTINGS_CHANNELS.save, { maxAttempts: 6, imessageAttemptsBeforeSms: 3, defaultPhoneRegion: 'GB' });
    expect(saved).toEqual({ ok: true, message: 'Saved' });

    // Then the bridge holds them, and the next snapshot shows them.
    const shown = await snapshotIsBridgeSettings(stand, token);
    expect(shown).toMatchObject({ maxAttempts: 6, imessageAttemptsBeforeSms: 3, defaultPhoneRegion: 'GB' });

    // And a send an agent queues afterwards to a UK mobile, typed without its country code, is stored as its E.164 number.
    const agent = await connectAsOwner();
    const sendAt = localOfInstant(Date.now() + HOUR_MS, UTC);
    const sent = await readToolAs(agent, 'send_text', { to: '07700 900123', text: 'F025 region text', sendAt, timezone: UTC, askedBy: ASKED_BY_OWNER });
    const requestId = sent['requestId'] as string;
    onTestFinished(() => deleteOutboxDocument(requestId));
    expect(await sendStatus(token, requestId)).toMatchObject({ to: '+447700900123', status: 'scheduled' });
  }),
);

test('a refused save reaches the owner as the bridge\'s reason; a malformed save or another sender\'s never reaches the bridge @TS012 @errorPath', { timeout: 60_000 }, () => {
  const { fetch, exchanges } = recordingFetch();
  return withSendingApp(
    async ({ launched: { app }, token }) => {
      // Given the popover open on the bridge's default settings (a retry limit of 15).
      await useBridgeSettings({});
      const { stand } = openSettings(app);
      const before = await snapshotIsBridgeSettings(stand, token);

      // When the owner saves an SMS switch above the retry limit, the answer is the bridge's reason for that field.
      const refused = await stand.intent(SETTINGS_CHANNELS.save, { imessageAttemptsBeforeSms: 20 });
      expect(refused).toEqual({ ok: false, message: expect.stringMatching(/retry limit/i), problems: [{ field: 'imessageAttemptsBeforeSms', message: expect.any(String) }] });
      const { message, problems } = refused as { message: string; problems: { message: string }[] };
      expect(message).toBe(problems[0]?.message);
      expect(await bridgeSettings(token)).toEqual(before);

      // And a save of the wrong shape answers a fixed line, with no call to the bridge.
      const updates = () => exchanges.filter(({ url }) => url.pathname.endsWith('/settings.update')).length;
      const madeBefore = updates();
      for (const input of [{ maxAttempts: '6' }, { maxAttempts: 6, sendsPaused: true }, {}, null, 'maxAttempts=6']) {
        expect(await stand.intent(SETTINGS_CHANNELS.save, input)).toMatchObject({ ok: false, message: expect.any(String) });
      }
      // And so does a save from any other sender.
      expect(await stand.intent(SETTINGS_CHANNELS.save, { maxAttempts: 6 }, {})).toMatchObject({ ok: false, message: expect.any(String) });
      await delay(NO_CALL_MS);
      expect(updates()).toBe(madeBefore);
      expect(await bridgeSettings(token)).toEqual(before);
    },
    { fetch },
  );
});

test('keep-awake follows the setting and the pending sends; signed out, the panel is not linked and nothing is held @TS013 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, keychain, token }) => {
    // Given a send scheduled an hour ahead, and the popover open: nothing is held (keep-awake is off by default).
    await useBridgeSettings({});
    const { stand, power } = openSettings(app);
    const first = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    await snapshotIsBridgeSettings(stand, token);
    await vi.waitFor(() => expect(app.openSendRequests.has(first.requestId)).toBe(true), { timeout: SNAPSHOT_WAIT_MS });
    expect(power.calls).toEqual([]);

    // When the owner turns keep-awake on, the Mac is held awake.
    expect(await stand.intent(SETTINGS_CHANNELS.save, { keepAwakeWhileSending: true })).toEqual({ ok: true, message: 'Saved' });
    await powerCallsAre(power, ['start 1']);

    // When that send is cancelled, nothing is pending, and it lets go.
    expect((await requestTrpc(token, 'outbox.cancel', { requestId: first.requestId })).status).toBe(200);
    await powerCallsAre(power, ['start 1', 'stop 1']);

    // When another send is pending, it holds again; turned off, it lets go though the send is still pending.
    await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    await powerCallsAre(power, ['start 1', 'stop 1', 'start 2']);
    expect(await stand.intent(SETTINGS_CHANNELS.save, { keepAwakeWhileSending: false })).toEqual({ ok: true, message: 'Saved' });
    await powerCallsAre(power, ['start 1', 'stop 1', 'start 2', 'stop 2']);

    // When the bridge ends the app's sign-in.
    await deleteClientRecord(await registeredClientId(keychain));
    await waitForMenuLines(app, ['Signed out', 'The bridge ended this sign-in.'], SIGN_OUT_WAIT_MS);

    // Then the snapshot says it is not linked, a save answers that this Mac is not linked, and nothing is held.
    await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' }), { timeout: SNAPSHOT_WAIT_MS });
    expect(await stand.intent(SETTINGS_CHANNELS.save, { keepAwakeWhileSending: true })).toMatchObject({ ok: false, message: expect.stringMatching(/linked/i) });
    expect(power.held.size).toBe(0);
  }),
);

/** The popover with the Settings panel on this app and keep-awake on a stand-in blocker (not yet opened). */
function settingsPopover(app: BridgeApp): { stand: PopoverStandIn; power: PowerStandIn } {
  const power = powerStandIn();
  const keepAwake = new KeepAwake({ core: app, blocker: power.blocker });
  return { stand: popoverStandIn([settingsPanel(app, keepAwake)]), power };
}

/** The popover with the Settings panel, opened and its page ready. */
function openSettings(app: BridgeApp): { stand: PopoverStandIn; power: PowerStandIn } {
  const popover = settingsPopover(app);
  popover.stand.controller.open();
  popover.stand.windows[0]?.ready();
  return popover;
}

function powerStandIn(): PowerStandIn {
  const power: PowerStandIn = {
    calls: [],
    held: new Set(),
    blocker: {
      start: () => {
        const id = power.calls.filter((call) => call.startsWith('start')).length + 1;
        power.held.add(id);
        power.calls.push(`start ${id}`);
        return id;
      },
      stop: (id) => {
        power.held.delete(id);
        power.calls.push(`stop ${id}`);
      },
    },
  };
  return power;
}

/** Makes the bridge's settings these (and only these) for the rest of the test, then removes them. */
async function useBridgeSettings(settings: Record<string, number>): Promise<void> {
  await writeSendSettings(settings);
  onTestFinished(() => writeSendSettings(null));
}

/** The bridge's settings, read with the app's token. */
async function bridgeSettings(token: string): Promise<OwnerSettings> {
  const response = await requestTrpc(token, 'settings.get', {}, { query: true });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { data: OwnerSettings } }).result.data;
}

/** The last Settings snapshot the popover's open window was sent. */
function latestSnapshot(stand: PopoverStandIn): SettingsSnapshot | undefined {
  return latestOn(stand, SETTINGS_CHANNELS.snapshot) as SettingsSnapshot | undefined;
}

/** Waits until the latest snapshot is loaded with the bridge's settings as they are now: those settings. */
function snapshotIsBridgeSettings(stand: PopoverStandIn, token: string): Promise<OwnerSettings> {
  return vi.waitFor(
    async () => {
      const settings = await bridgeSettings(token);
      expect(latestSnapshot(stand)).toMatchObject({ state: 'loaded', settings });
      return settings;
    },
    { timeout: SNAPSHOT_WAIT_MS, interval: 100 },
  );
}

/** Waits until the power blocker's calls are these. */
function powerCallsAre(power: PowerStandIn, calls: string[]): Promise<void> {
  return vi.waitFor(() => expect(power.calls).toEqual(calls), { timeout: SNAPSHOT_WAIT_MS, interval: 100 });
}
