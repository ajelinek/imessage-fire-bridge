// F017 TS010-TS013 (Mac side): the tray popover's Pending Sends panel, on the emulator bridge with a fixture Mac and a
// Messages stand-in (send-support.ts), so no test runs the real osascript; the popover's controller runs on window and
// IPC stand-ins (popover-support.ts) with the real panel on the linked app. The Linked menu's "Open Bridge Panel…"
// opens it; its snapshot is the bridge's own list of pending sends, refetched on every outbox change; the owner's edit
// and cancel reach the bridge through the app, and the Mac sends the edited text at its new time, or nothing once
// cancelled. A refusal reaches the owner as the bridge's message, an intent from another sender changes nothing, and once
// the app is signed out the panel says it is not linked.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { localOfInstant } from '../../function/src/local-time.js';
import type { PendingSends } from '../../function/src/pending-sends.js';
import { clientRecordId, deleteClientRecord, outboxDocuments, requestTrpc, writeFirestoreDocument } from '../../function/test/support.js';
import { PENDING_SENDS_CHANNELS, pendingSendsPanel, type PendingSendsSnapshot } from '../src/pending-sends-panel.js';
import { latestSnapshot as latestOn, openedPopover, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { osascriptCalls, queueSend, sendArgs, sendStatus, statusReaches, STATUS_WAIT_MS, withSendingApp } from './send-support.js';
import { chooseFromMenu, EMULATOR_TOKEN_LIFETIME_S, JANE, POPOVER_ITEM, registeredClientId, waitForMenuLines } from './support.js';

const UTC = 'UTC';
const HOUR_MS = 60 * 60 * 1_000;
const NEW_TEXT = 'F017 edited text';
// How far ahead an edit moves a send the test then sees sent, and how long past an old send time nothing may be sent.
const SOON_MS = 3_000;
const MARGIN_MS = 1_500;
// How long a snapshot takes to follow a change at the bridge (the outbox listener, then the list fetch).
const SNAPSHOT_WAIT_MS = 10_000;
// The app signs out within one access-token lifetime of its registration being deleted, and a little more.
const SIGN_OUT_WAIT_MS = 3 * EMULATOR_TOKEN_LIFETIME_S * 1_000;

test('the owner opens the popover from the Linked menu and sees the bridge\'s pending sends, kept current @TS010 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, keychain, token }) => {
    // Given two sends scheduled an hour and two hours ahead.
    await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + 2 * HOUR_MS, UTC), timezone: UTC });

    // When the owner chooses "Open Bridge Panel…" from the Linked menu.
    const stand = popoverStandIn([pendingSendsPanel(app)]);
    await chooseFromMenu(app, POPOVER_ITEM, undefined, stand.controller);

    // Then the popover opens, and once its page is ready its Pending Sends snapshot is the bridge's own list.
    expect(stand.windows).toHaveLength(1);
    stand.windows[0]?.ready();
    await snapshotIsBridgeList(stand, token, 2);

    // When an agent schedules another send, a new snapshot including it arrives without reopening.
    const third = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + 3 * HOUR_MS, UTC), timezone: UTC });
    const listed = await snapshotIsBridgeList(stand, token, 3);
    expect(listed.sends.at(-1)).toMatchObject({ requestId: third.requestId, text: third.text, status: 'scheduled', canEdit: true, canCancel: true });
    // And each names the app that requested it (here the Mac app) by its Connected apps id, never its raw client_id.
    const clientId = await registeredClientId(keychain);
    expect(listed.sends.at(-1)?.requestedBy).toMatchObject({ id: clientRecordId(clientId), revoked: false });
    expect(JSON.stringify(listed)).not.toContain(clientId);
  }),
);

test('the owner edits a scheduled send from the popover and the Mac sends the edited text at the new time @TS011 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, jane, messages, token }) => {
    // Given a send scheduled an hour ahead, and the popover open.
    const request = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    const stand = openPopover(app);

    // When the owner edits its text and moves it to a moment from now, in the request's zone.
    const sendAt = localOfInstant(Date.now() + SOON_MS, UTC);
    expect(await stand.intent(PENDING_SENDS_CHANNELS.edit, { requestId: request.requestId, text: NEW_TEXT, sendAt })).toEqual({ ok: true, message: 'Saved' });

    // Then the bridge holds the new time.
    const edited = await sendStatus(token, request.requestId);
    expect(edited).toMatchObject({ status: 'scheduled', localSendAt: sendAt, timezone: UTC });

    // And the Mac sends the new text once, no earlier than the new time, and records it sent.
    await statusReaches(token, request.requestId, 'sent', SOON_MS + STATUS_WAIT_MS);
    expect(sendArgs(messages)).toEqual([[NEW_TEXT, jane.guid]]);
    expect(osascriptCalls(messages)[0]?.at).toBeGreaterThanOrEqual(Date.parse(edited.sendAt ?? ''));
  }),
);

test('the owner cancels scheduled sends from the popover and nothing is sent @TS012', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, messages, token }) => {
    // Given a send scheduled a moment from now and one an hour ahead, and the popover open.
    const soonAt = Date.now() + SOON_MS;
    const soon = await queueSend(token, JANE, { sendAt: localOfInstant(soonAt, UTC), timezone: UTC });
    const later = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    const stand = openPopover(app);
    await snapshotIsBridgeList(stand, token, 2);

    // When the owner cancels both.
    for (const { requestId } of [soon, later]) {
      expect(await stand.intent(PENDING_SENDS_CHANNELS.cancel, { requestId })).toEqual({ ok: true, message: 'Cancelled' });
      // Then the bridge shows it cancelled.
      expect((await sendStatus(token, requestId)).status).toBe('cancelled');
    }

    // And the next snapshot lists neither.
    await snapshotIsBridgeList(stand, token, 0);
    // And nothing is sent past the old send time.
    await delay(soonAt + MARGIN_MS - Date.now());
    expect(osascriptCalls(messages)).toEqual([]);
  }),
);

test('a refusal reaches the owner as the bridge\'s message; another sender changes nothing; signed out, the panel is not linked @TS013 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, keychain, token }) => {
    // Given a send the bridge holds as sending (its lease just started), and one scheduled an hour ahead.
    const sending = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    await writeFirestoreDocument(`outbox/${sending.requestId}`, { status: { stringValue: 'sending' }, sendingAt: { timestampValue: new Date().toISOString() } });
    const scheduled = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });
    const stand = openPopover(app);

    // When the owner cancels the one being sent, the answer is the bridge's refusal: the Mac is sending it.
    const refused = await stand.intent(PENDING_SENDS_CHANNELS.cancel, { requestId: sending.requestId });
    expect(refused).toEqual({ ok: false, message: expect.stringMatching(/mac is sending/i) });
    expect((await sendStatus(token, sending.requestId)).status).toBe('sending');

    // And an edit from any other sender is refused, and the bridge is unchanged.
    const before = await sendStatus(token, scheduled.requestId);
    expect(await stand.intent(PENDING_SENDS_CHANNELS.edit, { requestId: scheduled.requestId, text: NEW_TEXT }, {})).toEqual({ ok: false, message: expect.any(String) });
    // And so is an edit whose input is not a request's.
    expect(await stand.intent(PENDING_SENDS_CHANNELS.edit, { requestId: 7, text: NEW_TEXT })).toEqual({ ok: false, message: expect.any(String) });
    expect(await sendStatus(token, scheduled.requestId)).toEqual(before);

    // When the bridge ends the app's sign-in.
    await deleteClientRecord(await registeredClientId(keychain));
    await waitForMenuLines(app, ['Signed out', 'The bridge ended this sign-in.'], SIGN_OUT_WAIT_MS);

    // Then the panel's snapshot says it is not linked, and an intent answers that this Mac is not linked.
    await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' }), { timeout: SNAPSHOT_WAIT_MS });
    expect(await stand.intent(PENDING_SENDS_CHANNELS.cancel, { requestId: scheduled.requestId })).toEqual({ ok: false, message: expect.stringMatching(/linked/i) });
    // (The app's token is no longer good, so the bridge's copy is read as an administrator.)
    const stored = (await outboxDocuments()).find(({ name }) => name.endsWith(`/outbox/${scheduled.requestId}`));
    expect(stored?.fields?.['status']).toEqual({ stringValue: 'scheduled' });
  }),
);

/** The popover with the Pending Sends panel on this app, opened and its page ready. */
function openPopover(app: Parameters<typeof pendingSendsPanel>[0]): PopoverStandIn {
  return openedPopover([pendingSendsPanel(app)]);
}

/** The last Pending Sends snapshot the popover's open window was sent. */
function latestSnapshot(stand: PopoverStandIn): PendingSendsSnapshot | undefined {
  return latestOn(stand, PENDING_SENDS_CHANNELS.snapshot) as PendingSendsSnapshot | undefined;
}

/** Waits until the latest snapshot is loaded with this many sends, exactly as the bridge lists them now: that list. */
function snapshotIsBridgeList(stand: PopoverStandIn, token: string, count: number): Promise<PendingSends> {
  return vi.waitFor(
    async () => {
      const response = await requestTrpc(token, 'outbox.listPending', {}, { query: true });
      const listed = ((await response.json()) as { result: { data: PendingSends } }).result.data;
      expect(listed.sends).toHaveLength(count);
      expect(latestSnapshot(stand)).toEqual({ state: 'loaded', paused: false, ...listed });
      return listed;
    },
    { timeout: SNAPSHOT_WAIT_MS, interval: 100 },
  );
}
