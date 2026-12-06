// F021 TS006-TS008 (Mac side): the tray popover's Send History panel, on the emulator bridge with a fixture Mac and a
// Messages stand-in (send-support.ts), so no test runs the real osascript; the popover's controller runs on window and
// IPC stand-ins (popover-support.ts) with the real panel on the app. Its snapshot is the bridge's own first page of the
// send history (outbox.history), failures included, refetched when a send finishes; read-only, its one intent is the
// page's Try Again. Before link and after sign-out it says it is not linked, and a failed fetch shows only the panel's
// fixed message.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test, vi } from 'vitest';
import type { SendHistory } from '../../function/src/send-history.js';
import { ASKED_BY_OWNER, deleteClientRecord, requestTrpc } from '../../function/test/support.js';
import { LOAD_FAILED } from '../src/bridge-list-feed.js';
import { SEND_HISTORY_CHANNELS, sendHistoryPanel, type SendHistorySnapshot } from '../src/send-history-panel.js';
import { latestSnapshot as latestOn, openedPopover, type PopoverStandIn } from './popover-support.js';
import { GRACE_MS, queueSend, statusReaches, useSendSettings, withSendingApp } from './send-support.js';
import { EMULATOR_TOKEN_LIFETIME_S, JANE, registeredClientId, waitForMenuLines, withLaunchedApp } from './support.js';

const PRELOAD = join(import.meta.dirname, '..', 'src', 'popover-preload.cts');
const HISTORY_PATH = '/trpc/outbox.history';
// How long a snapshot takes to follow a change at the bridge (the outbox listener, then the history fetch).
const SNAPSHOT_WAIT_MS = 10_000;
// The app signs out within one access-token lifetime of its registration being deleted, and a little more.
const SIGN_OUT_WAIT_MS = 3 * EMULATOR_TOKEN_LIFETIME_S * 1_000;
// One attempt per send, so a failed one fails at once (attempts exhausted).
const ONE_ATTEMPT = { maxAttempts: 1, imessageAttemptsBeforeSms: 5, backoffBaseSeconds: 1, backoffMaxSeconds: 1 };

test('the owner opens the popover and sees the recent send history, its failure included @TS006 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, messages, token }) => {
    // Given a send Messages failed (its one attempt spent) and one the Mac sent.
    await useSendSettings(ONE_ATTEMPT);
    messages.plan = ['fails'];
    const failed = await queueSend(token, JANE);
    await statusReaches(token, failed.requestId, 'failed');
    const sent = await queueSend(token, JANE);
    await statusReaches(token, sent.requestId, 'sent');

    // When the owner opens the popover and its page is ready.
    const stand = openPopover(app);

    // Then the Send History snapshot is the bridge's own first page: newest first, the failure with its reason and
    // attempt, each naming the app that requested it and who asked for it (the owner, for the details' "Asked by").
    const history = await snapshotIsBridgeHistory(stand, token, (sends) => sends[0]?.requestId === sent.requestId);
    expect(history.sends.slice(0, 2)).toMatchObject([
      { requestId: sent.requestId, status: 'sent', attempts: [{ n: 1, result: 'sent' }], requestedBy: { revoked: false }, askedBy: ASKED_BY_OWNER },
      { requestId: failed.requestId, status: 'failed', reason: 'attempts_exhausted', attempts: [{ n: 1, result: 'error' }], requestedBy: { revoked: false }, askedBy: ASKED_BY_OWNER },
    ]);
  }),
);

test('an unconfirmed send is in the history with its reason, and raises the failed-send badge as a failure does', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, messages, token }) => {
    // Given a send Messages took but wrote no row for, so it ended unconfirmed.
    messages.behavior = 'writesNothing';
    const request = await queueSend(token, JANE);
    await statusReaches(token, request.requestId, 'unconfirmed', GRACE_MS + SNAPSHOT_WAIT_MS);

    // When the owner opens the popover, then its history lists it first, unconfirmed with its reason.
    const stand = openPopover(app);
    const history = await snapshotIsBridgeHistory(stand, token, (sends) => sends[0]?.requestId === request.requestId);
    expect(history.sends[0]).toMatchObject({ status: 'unconfirmed', reason: 'no_match', attempts: [{ n: 1, result: 'no_match' }] });
    // And the failed-send badge counts it, unseen.
    expect(app.failedSends.active).toBe(true);
  }),
);

test('a send the Mac finishes reaches the open popover\'s history without reopening it @TS007', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    // Given the popover is open on the history.
    const stand = openPopover(app);
    await snapshotIsBridgeHistory(stand, token);

    // When an agent queues a text and the Mac sends it.
    const request = await queueSend(token, JANE);
    await statusReaches(token, request.requestId, 'sent');

    // Then a new snapshot lists it first, sent, with its attempt.
    const history = await snapshotIsBridgeHistory(stand, token, (sends) => sends[0]?.requestId === request.requestId && sends[0].status === 'sent');
    expect(history.sends[0]).toMatchObject({ requestId: request.requestId, text: request.text, status: 'sent', attempts: [{ n: 1, result: 'sent' }] });
  }),
);

test('before link the history is not linked @TS008 @errorPath', () =>
  withLaunchedApp(async ({ app }) => {
    const stand = openPopover(app);
    expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' });
  }),
);

test('a failed fetch shows the panel\'s fixed message, Try Again loads it, and signed out it is not linked @TS008 @errorPath', { timeout: 60_000 }, async () => {
  // The bridge refuses the history fetch while `failing`, with a body the panel must never show.
  let failing = true;
  const outage: FetchLike = async (url, init) => (failing && String(url).includes(HISTORY_PATH) ? new Response('private failure detail', { status: 503 }) : fetch(url, init));
  await withSendingApp(
    async ({ launched: { app }, keychain, token }) => {
      // When the owner opens the popover while the bridge's history call fails.
      const stand = openPopover(app);

      // Then its snapshot is failed with the panel's fixed message, quoting nothing of the failure.
      await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'failed', message: LOAD_FAILED }), { timeout: SNAPSHOT_WAIT_MS });
      expect(JSON.stringify(latestSnapshot(stand))).not.toContain('private');

      // When the bridge answers again and the owner chooses Try Again, the history loads.
      failing = false;
      await stand.intent(SEND_HISTORY_CHANNELS.refresh, undefined);
      await snapshotIsBridgeHistory(stand, token);

      // When the bridge ends the app's sign-in, the snapshot says it is not linked.
      await deleteClientRecord(await registeredClientId(keychain));
      await waitForMenuLines(app, ['Signed out', 'The bridge ended this sign-in.'], SIGN_OUT_WAIT_MS);
      await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' }), { timeout: SNAPSHOT_WAIT_MS });
    },
    { fetch: outage },
  );
});

test('the popover\'s preload names the Send History panel\'s channels @TS008', () => {
  const preload = readFileSync(PRELOAD, 'utf8');
  expect(Object.values(SEND_HISTORY_CHANNELS).filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});

/** The popover with the Send History panel on this app, opened and its page ready. */
function openPopover(app: Parameters<typeof sendHistoryPanel>[0]): PopoverStandIn {
  return openedPopover([sendHistoryPanel(app)]);
}

/** The last Send History snapshot the popover's open window was sent. */
function latestSnapshot(stand: PopoverStandIn): SendHistorySnapshot | undefined {
  return latestOn(stand, SEND_HISTORY_CHANNELS.snapshot) as SendHistorySnapshot | undefined;
}

/** Waits until the latest snapshot is loaded with exactly the bridge's first page of history now, which `holds`: that page. */
function snapshotIsBridgeHistory(stand: PopoverStandIn, token: string, holds: (sends: SendHistory['sends']) => boolean = () => true): Promise<SendHistory> {
  return vi.waitFor(
    async () => {
      const response = await requestTrpc(token, 'outbox.history', {}, { query: true });
      const history = ((await response.json()) as { result: { data: SendHistory } }).result.data;
      expect(holds(history.sends)).toBe(true);
      expect(latestSnapshot(stand)).toEqual({ state: 'loaded', ...history });
      return history;
    },
    { timeout: SNAPSHOT_WAIT_MS, interval: 100 },
  );
}
