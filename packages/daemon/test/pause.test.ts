// F019 TS005-TS009 (Mac side): pause all sends, on the emulator bridge with a fixture Mac and a Messages stand-in
// (send-support.ts), so no test runs the real osascript. The owner pauses and resumes from the Linked menu's "Pause All
// Sends" checkbox (chosen as main.ts wires it, through the app's send pause); while paused Messages is never asked, a
// send already in retry is not tried again and a scheduled send that comes due waits; resuming sends what waited, oldest
// first. A pause made at the bridge without the app is still honoured (the claim answers paused) and shown, and a
// restarted app reads it when it links. The Pending Sends panel's snapshot says whether sending is paused. Each test
// resumes at the bridge when it ends, so no other test starts paused.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { localOfInstant } from '../../function/src/local-time.js';
import { requestTrpc, writeFirestoreDocument } from '../../function/test/support.js';
import { PENDING_SENDS_CHANNELS, pendingSendsPanel } from '../src/pending-sends-panel.js';
import { latestSnapshot, openedPopover } from './popover-support.js';
import { osascriptCalls, queueSend, sendArgs, sendStatus, statusReaches, STATUS_WAIT_MS, useSendSettings, withSendingApp } from './send-support.js';
import { chooseFromMenu, JANE, PAUSE_ITEM, pauseItemShown, withRestartedApp } from './support.js';

const UTC = 'UTC';
// How long the test watches that nothing is sent while paused, and how long past a due time it waits.
const HOLD_MS = 3_000;
const MARGIN_MS = 1_500;
// A scheduled send's lead, and a retry's backoff (long enough for the test to pause before it comes due).
const AHEAD_MS = 4_000;
const BACKOFF_S = 3;
// How long the menu or a snapshot takes to follow a change at the bridge (a claim, or a list fetch).
const FOLLOW_MS = 10_000;
const UNCHECKED = { line: PAUSE_ITEM, canBeChosen: true, selected: false };
const CHECKED = { ...UNCHECKED, selected: true };

test('the owner pauses from the menu bar, nothing is sent, then resumes and the waiting sends go out oldest first @TS005 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, jane, messages, token }) => {
    resumeWhenFinished();
    // Given the app is linked and sending is not paused: "Pause All Sends" is unchecked.
    await vi.waitFor(() => expect(app.sendPause.paused).toBe(false), { timeout: FOLLOW_MS });
    expect(pauseItemShown(app)).toEqual(UNCHECKED);

    // When the owner chooses "Pause All Sends".
    await chooseFromMenu(app, PAUSE_ITEM);

    // Then it shows checked, and the bridge says sending is paused.
    expect(pauseItemShown(app)).toEqual(CHECKED);
    expect(await bridgePause(token)).toMatchObject({ sendsPaused: true, pausedAt: expect.any(String) });

    // When three texts are queued, one after another.
    const queued = [await queueSend(token, JANE), await queueSend(token, JANE), await queueSend(token, JANE)];

    // Then for a few seconds Messages is never asked, and all three stay queued.
    await delay(HOLD_MS);
    expect(osascriptCalls(messages)).toEqual([]);
    for (const { requestId } of queued) expect((await sendStatus(token, requestId)).status).toBe('queued');

    // When the owner chooses "Pause All Sends" again.
    await chooseFromMenu(app, PAUSE_ITEM);

    // Then it shows unchecked, and the three are sent, oldest first, each recorded sent.
    expect(pauseItemShown(app)).toEqual(UNCHECKED);
    for (const { requestId } of queued) await statusReaches(token, requestId, 'sent', 3 * STATUS_WAIT_MS);
    expect(sendArgs(messages)).toEqual(queued.map(({ text }) => [text, jane.guid]));
  }),
);

test('a pause stops a send already in retry until the owner resumes @TS006', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, messages, token }) => {
    resumeWhenFinished();
    // Given a backoff of a few seconds, and Messages failing the first send, so the text waits to retry.
    await useSendSettings({ backoffBaseSeconds: BACKOFF_S, backoffMaxSeconds: BACKOFF_S, maxAttempts: 4, imessageAttemptsBeforeSms: 4 });
    messages.plan = ['fails', 'sends'];
    const request = await queueSend(token, JANE);
    const waiting = await statusReaches(token, request.requestId, 'retry_wait');

    // When the owner pauses before its next attempt is due, and that time passes.
    await chooseFromMenu(app, PAUSE_ITEM);
    await delay(Date.parse(waiting.nextAttemptAt ?? '') + MARGIN_MS - Date.now());

    // Then no second attempt is made: Messages was asked once, and the text still waits with one attempt.
    expect(osascriptCalls(messages)).toHaveLength(1);
    expect(await sendStatus(token, request.requestId)).toMatchObject({ status: 'retry_wait', attempts: [{ n: 1 }] });

    // When the owner resumes, the second attempt is made and sends it.
    await chooseFromMenu(app, PAUSE_ITEM);
    const sent = await statusReaches(token, request.requestId, 'sent', 2 * STATUS_WAIT_MS);
    expect(sent.attempts).toMatchObject([{ n: 1, result: 'error' }, { n: 2, result: 'sent' }]);
    expect(osascriptCalls(messages)).toHaveLength(2);
  }),
);

test('a scheduled send that comes due during a pause waits for the owner to resume @TS007', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, jane, messages, token }) => {
    resumeWhenFinished();
    // Given a text scheduled a few seconds ahead.
    const request = await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + AHEAD_MS, UTC), timezone: UTC });
    const { sendAt } = await sendStatus(token, request.requestId);

    // When the owner pauses, and its sendAt passes.
    await chooseFromMenu(app, PAUSE_ITEM);
    await delay(Date.parse(sendAt ?? '') + MARGIN_MS - Date.now());

    // Then it is not sent: still scheduled, and Messages never asked.
    expect(osascriptCalls(messages)).toEqual([]);
    expect((await sendStatus(token, request.requestId)).status).toBe('scheduled');

    // When the owner resumes, it is sent.
    await chooseFromMenu(app, PAUSE_ITEM);
    await statusReaches(token, request.requestId, 'sent');
    expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
  }),
);

test('the bridge\'s pause holds even when the app didn\'t make it, and a restarted app shows it @TS008 @errorPath', { timeout: 90_000 }, () =>
  withSendingApp(async (sending) => {
    const { launched, jane, messages, token } = sending;
    resumeWhenFinished();
    // Given the app is linked and holds sending as not paused.
    await vi.waitFor(() => expect(launched.app.sendPause.paused).toBe(false), { timeout: FOLLOW_MS });

    // When sending is paused at the bridge (not by the app), and a text is queued.
    await pauseAtBridge();
    const request = await queueSend(token, JANE);

    // Then the app's claim is declined as paused, so the menu shows "Pause All Sends" checked, and nothing is sent.
    await vi.waitFor(() => expect(pauseItemShown(launched.app)).toEqual(CHECKED), { timeout: FOLLOW_MS });
    expect(launched.logs).toContain(`send not claimed (paused): requestId=${request.requestId}`);
    await delay(HOLD_MS);
    expect(osascriptCalls(messages)).toEqual([]);
    expect((await sendStatus(token, request.requestId)).status).toBe('queued');

    // When the app restarts while paused.
    await launched.app.stop();
    await withRestartedApp(sending.keychain, async ({ app }) => {
      await app.start();
      // Then once linked the menu shows it checked, and nothing is sent.
      await vi.waitFor(() => expect(pauseItemShown(app)).toEqual(CHECKED), { timeout: FOLLOW_MS });
      await delay(HOLD_MS);
      expect(osascriptCalls(messages)).toEqual([]);

      // When the owner resumes from the menu, the text is sent.
      await chooseFromMenu(app, PAUSE_ITEM);
      expect(pauseItemShown(app)).toEqual(UNCHECKED);
      await statusReaches(token, request.requestId, 'sent');
      expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
    }, sending.options);
  }),
);

test('the Pending Sends panel says sending is paused, and stops saying so once the owner resumes @TS009', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    resumeWhenFinished();
    // Given sending is paused, a queued text, and the popover open on the Pending Sends panel.
    await chooseFromMenu(app, PAUSE_ITEM);
    const request = await queueSend(token, JANE);
    const stand = openedPopover([pendingSendsPanel(app)]);
    const snapshot = () => latestSnapshot(stand, PENDING_SENDS_CHANNELS.snapshot);

    // Then its snapshot says sending is paused, and lists the waiting text.
    await vi.waitFor(() => expect(snapshot()).toMatchObject({ state: 'loaded', paused: true, sends: [{ requestId: request.requestId, status: 'queued' }] }), {
      timeout: FOLLOW_MS,
    });

    // When the owner resumes, a later snapshot says sending is not paused.
    await chooseFromMenu(app, PAUSE_ITEM);
    await vi.waitFor(() => expect(snapshot()).toMatchObject({ state: 'loaded', paused: false }), { timeout: FOLLOW_MS });
  }),
);

/** What the bridge says of the pause (settings.sendsPaused), read with the app's token. */
async function bridgePause(token: string): Promise<unknown> {
  const response = await requestTrpc(token, 'settings.sendsPaused', {}, { query: true });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { data: unknown } }).result.data;
}

/** Pauses sending at the bridge as an administrator, as no app did: system/settings' data is only sendsPaused. */
function pauseAtBridge(): Promise<void> {
  return writeFirestoreDocument('system/settings', { data: { mapValue: { fields: { sendsPaused: { booleanValue: true } } } } });
}

/** At the end of the test, removes the pause from system/settings, its other fields kept. */
function resumeWhenFinished(): void {
  onTestFinished(() => writeFirestoreDocument('system/settings', {}, ['data.sendsPaused', 'data.sendsPausedAt']));
}
