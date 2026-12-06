// F016 TS010-TS013 (Mac side): scheduled sends, on the emulator bridge with a fixture Mac and a Messages stand-in
// (send-support.ts), so no test runs the real osascript. A request scheduled ahead waits on the app's timer until its
// sendAt, is then claimed (the bridge decides it is due by its own clock) and sent as any queued text; one whose time
// passed while the app was not running is sent as soon as the app starts; one far ahead is never sent early, and no timer
// past Node's limit is ever set. The app sends the Mac's time zone to the bridge as the owner's once each time it links
// (the zone read through the app's seam).
import { setTimeout as delay } from 'node:timers/promises';
import { expect, onTestFinished, test, vi } from 'vitest';
import { collectionDocuments, recordingFetch, writeSendSettings } from '../../function/test/support.js';
import { osascriptCalls, queueSend, sendArgs, sendStatus, statusReaches, STATUS_WAIT_MS, withSendingApp, type Sending } from './send-support.js';
import { JANE, withRestartedApp } from './support.js';

const UTC = 'UTC';
// How far ahead a text is scheduled in the tests that see it sent, and how long before its sendAt the test checks that
// nothing was sent.
const AHEAD_MS = 4_000;
const BEFORE_DUE_MS = 2_500;
// A sendAt past Node's longest timer (2^31-1 ms, about 24.8 days).
const FAR_AHEAD_MS = 40 * 24 * 60 * 60 * 1_000;
// How long the app runs with a far-ahead request before the test checks that nothing happened.
const FAR_AHEAD_RUN_MS = 3_000;
const CLAIM_PATH = '/trpc/outbox.claim';
// How long TS013 waits to see a zone change not sent while linked, and how long the bridge's settings take to follow.
const ZONE_QUIET_MS = 1_000;
const ZONE_WAIT_MS = 5_000;

test('a text scheduled a few seconds ahead is not sent before its sendAt, then is claimed, sent and recorded sent @TS010 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ jane, messages, token }) => {
    // When a client schedules a text to Jane a few seconds ahead.
    const request = await queueSend(token, JANE, { sendAt: localUtc(Date.now() + AHEAD_MS), timezone: UTC });
    const { sendAt } = await sendStatus(token, request.requestId);

    // Then before its sendAt nothing is sent, and it is still scheduled.
    await delay(BEFORE_DUE_MS);
    expect(osascriptCalls(messages)).toEqual([]);
    expect((await sendStatus(token, request.requestId)).status).toBe('scheduled');

    // And once due it is sent once to Jane's chat, no earlier than its sendAt, and recorded sent on its first attempt.
    const sent = await statusReaches(token, request.requestId, 'sent', AHEAD_MS + STATUS_WAIT_MS);
    expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
    expect(messages.calls[0]?.at).toBeGreaterThanOrEqual(Date.parse(sendAt ?? ''));
    expect(sent).toMatchObject({ sentMessageGuid: messages.written[0]?.guid, attempts: [{ n: 1, service: 'iMessage', method: 'chat', result: 'sent' }] });
  }),
);

test('a text whose sendAt passed while the app was not running is sent as soon as the app starts @TS011', { timeout: 60_000 }, () =>
  withSendingApp(async (sending) => {
    const { jane, messages, token } = sending;
    // Given the app is not running, and a text was scheduled for a moment that has since passed.
    await sending.launched.app.stop();
    const request = await queueSend(token, JANE, { sendAt: localUtc(Date.now() + 1_000), timezone: UTC });
    await delay(2_000);
    expect((await sendStatus(token, request.requestId)).status).toBe('scheduled');
    expect(osascriptCalls(messages)).toEqual([]);

    // When the app starts again, it sends the text.
    await whenRestarted(sending, async () => {
      await statusReaches(token, request.requestId, 'sent');
      expect(sendArgs(messages)).toEqual([[request.text, jane.guid]]);
    });
  }),
);

test('a text scheduled beyond the longest timer is never sent early, and no timer past that limit is set @TS012', { timeout: 60_000 }, async () => {
  const overflows = timerOverflowWarnings();
  const { fetch, exchanges } = recordingFetch();
  await withSendingApp(
    async ({ messages, token }) => {
      // When a client schedules a text 40 days ahead, and the app runs a while.
      const request = await queueSend(token, JANE, { sendAt: localUtc(Date.now() + FAR_AHEAD_MS), timezone: UTC });
      await delay(FAR_AHEAD_RUN_MS);

      // Then the app made no claim and sent nothing, the request is still scheduled, and no timer overflowed.
      expect(exchanges.filter(({ url }) => url.pathname === CLAIM_PATH)).toEqual([]);
      expect(osascriptCalls(messages)).toEqual([]);
      expect((await sendStatus(token, request.requestId)).status).toBe('scheduled');
      expect(overflows).toEqual([]);
    },
    { fetch },
  );
});

test('the app sends the Mac\'s time zone to the bridge once each time it links @TS013', { timeout: 60_000 }, async () => {
  let zone = 'America/Chicago';
  onTestFinished(() => writeSendSettings(null));
  await withSendingApp(
    async (sending) => {
      // Once linked, the bridge holds the Mac's zone as the owner's.
      await ownerTimezoneReaches('America/Chicago');

      // A change while linked waits for the next link open: nothing sends it meanwhile.
      zone = 'Europe/London';
      await delay(ZONE_QUIET_MS);
      await ownerTimezoneReaches('America/Chicago');
      expect(sending.launched.logs.filter((line) => line.startsWith('owner time zone sent'))).toHaveLength(1);

      // The next link open (the app started again) sends the new zone.
      await sending.launched.app.stop();
      await whenRestarted(sending, () => ownerTimezoneReaches('Europe/London'));
    },
    { ownerTimezone: { read: () => zone } },
  );
});

/** A local date-time in UTC (sendAt's form, to the second) for this instant. */
function localUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/** Runs the body with the app started again on the same keychain and fixture Mac. */
function whenRestarted({ keychain, options }: Sending, body: () => Promise<void>): Promise<void> {
  return withRestartedApp(
    keychain,
    async (restarted) => {
      await restarted.app.start();
      await body();
    },
    options,
  );
}

/** Every TimeoutOverflowWarning Node emits from now to the end of the test (a timer longer than Node allows). */
function timerOverflowWarnings(): string[] {
  const warnings: string[] = [];
  const listener = (warning: Error): void => {
    if (warning.name === 'TimeoutOverflowWarning') warnings.push(warning.message);
  };
  process.on('warning', listener);
  onTestFinished(() => {
    process.off('warning', listener);
  });
  return warnings;
}

/** Waits until the bridge's system/settings holds this owner's zone. */
function ownerTimezoneReaches(zone: string): Promise<void> {
  return vi.waitFor(
    async () => {
      const settings = (await collectionDocuments('system')).find(({ name }) => name.endsWith('/system/settings'));
      const data = settings?.fields?.['data'] as { mapValue?: { fields?: { ownerTimezone?: { stringValue?: string } } } } | undefined;
      expect(data?.mapValue?.fields?.ownerTimezone?.stringValue).toBe(zone);
    },
    { timeout: ZONE_WAIT_MS, interval: 100 },
  );
}
