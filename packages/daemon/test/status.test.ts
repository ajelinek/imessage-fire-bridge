// F023 TS001-TS007 (Mac side): the menu-bar status and alerts, on the emulator bridge with a fixture Mac (and a Messages
// stand-in where sending, send-support.ts), so no test runs the real osascript. The Linked menu's status section says when
// sync last confirmed a pass and how many sends are pending and scheduled (from the link's open requests); a sync failure
// that persists past the threshold (shortened here) and a failed send not yet seen in History each raise the attention
// icon, a tooltip part and a line, and each clears when resolved: the next confirmed pass, and the Send History page
// saying it has shown the failure (kept on this Mac across a restart). The popover's controller runs on window and IPC
// stand-ins (popover-support.ts) with the real Send History and Status panels; the Status panel's snapshot follows the
// same status.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test, vi } from 'vitest';
import { localOfInstant } from '../../function/src/local-time.js';
import { deleteClientRecord } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { POPOVER_SELECT_CHANNEL } from '../src/popover-window.js';
import { SEND_HISTORY_CHANNELS, sendHistoryPanel } from '../src/send-history-panel.js';
import { STATUS_CHANNELS, statusPanel, type StatusSnapshot } from '../src/status-panel.js';
import { latestSnapshot, openedPopover, popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { queueSend, resumeWhenFinished, statusReaches, STATUS_WAIT_MS, useSendSettings, withSendingApp, type FakeMessages } from './send-support.js';
import {
  chooseFromMenu,
  clearCloudCopy,
  countsLine,
  EMULATOR_TOKEN_LIFETIME_S,
  FAILED_SEND_LINE,
  HOUR_MS,
  JANE,
  HEALTH_CHECK_ITEM,
  LINKED_HOST,
  linkOwner,
  LIST_WAIT_MS,
  menuIconShown,
  menuLinesShown,
  menuShown,
  NOTHING_PENDING,
  PAUSE_ITEM,
  POPOVER_ITEM,
  registeredClientId,
  shortTime,
  statusSectionShown,
  SYNC_ERROR_LINE,
  syncedWithinBudget,
  THIS_MAC_ROW,
  UP_TO_DATE_LINES,
  waitForMenuLines,
  withLaunchedApp,
  withMacFixture,
  withRestartedApp,
  type FixtureChat,
  type MacFixture,
} from './support.js';
import { SYNC_CALL_PATH } from './sync-call-record.js';

const PRELOAD = join(import.meta.dirname, '..', 'src', 'popover-preload.cts');
const UTC = 'UTC';
const LINKED_TOOLTIP = 'iMessage Fire Bridge: Linked';
// How long the menu or a snapshot takes to follow a change at the bridge or on the Mac.
const FOLLOW_MS = 10_000;
// The sync error's threshold (a minute in the app), shortened; and how long past it the test watches.
const SYNC_ERROR_AFTER_MS = 3_000;
const MARGIN_MS = 1_500;
// One attempt per send, so a failed one fails at once (attempts exhausted).
const ONE_ATTEMPT = { maxAttempts: 1, imessageAttemptsBeforeSms: 5, backoffBaseSeconds: 1, backoffMaxSeconds: 1 };
// The app signs out within one access-token lifetime of its registration being deleted, and a little more.
const SIGN_OUT_WAIT_MS = 3 * EMULATOR_TOKEN_LIFETIME_S * 1_000;
const HEALTHY_SNAPSHOT = { state: 'loaded', pending: 0, scheduled: 0, paused: false, attention: [] };
/** A linked app syncing a fixture Mac with a chat with Jane. */
type Syncing = { mac: MacFixture; jane: FixtureChat; app: BridgeApp };

test('the Linked menu shows when sync last confirmed and nothing pending, after Pause All Sends, its icon solid @TS001 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app } }) => {
    // Given the app linked with nothing pending and its first sync pass done.
    await vi.waitFor(() => expect(app.syncHealth?.lastSyncedAt).toBeDefined(), { timeout: FOLLOW_MS });

    // Then the Linked menu reads "Linked", "Bridge: <host>", "Open Bridge Panel…", "Run Health Check…" (F027), "Pause
    // All Sends", a separator, the last-synced line (the time of the last confirmed pass) and the counts line, neither of
    // which can be chosen, then the cloud-copy section and Connected Apps as before (its rows include earlier tests'
    // Macs), and Quit last.
    const separator = { line: '(separator)' };
    await vi.waitFor(
      () => {
        const lines = menuLinesShown(app);
        expect(lines.slice(0, lines.findIndex(({ line }) => line === 'Connected Apps') + 1)).toEqual([
          { line: 'Linked', canBeChosen: false },
          { line: `Bridge: ${LINKED_HOST}`, canBeChosen: false },
          { line: POPOVER_ITEM, canBeChosen: true },
          { line: HEALTH_CHECK_ITEM, canBeChosen: true },
          { line: PAUSE_ITEM, canBeChosen: true, selected: false },
          separator,
          { line: `Last synced ${shortTime(app.syncHealth?.lastSyncedAt ?? Number.NaN)}`, canBeChosen: false },
          { line: NOTHING_PENDING, canBeChosen: false },
          separator,
          ...UP_TO_DATE_LINES,
          separator,
          { line: 'Connected Apps', canBeChosen: false },
        ]);
        expect(lines.slice(-3).map(({ line }) => line)).toEqual([THIS_MAC_ROW, '(separator)', 'Quit iMessage Fire Bridge']);
      },
      { timeout: LIST_WAIT_MS },
    );
    // And the icon is solid, and the tooltip as before.
    expect([menuIconShown(app), menuShown(app).tooltip]).toEqual(['solid', LINKED_TOOLTIP]);
  }),
);

test('the counts and the pause follow the outbox in the menu and the Status panel @TS002 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    resumeWhenFinished();
    const stand = openedPopover([statusPanel(app)]);
    // Given sending is paused.
    await vi.waitFor(() => expect(app.sendPause.paused).toBe(false), { timeout: FOLLOW_MS });
    await chooseFromMenu(app, PAUSE_ITEM);

    // When two texts are queued and one is scheduled an hour ahead.
    const queued = [await queueSend(token, JANE), await queueSend(token, JANE)];
    await queueSend(token, JANE, { sendAt: localOfInstant(Date.now() + HOUR_MS, UTC), timezone: UTC });

    // Then the menu shows "2 pending · 1 scheduled", the tooltip says sending is paused, and the icon is not attention.
    await vi.waitFor(() => expect(statusSectionShown(app)[1]?.line).toBe(countsLine(2, 1)), { timeout: FOLLOW_MS });
    expect([menuShown(app).tooltip, menuIconShown(app)]).toEqual([`${LINKED_TOOLTIP}, sending paused`, 'solid']);
    // And the Status panel's snapshot says so too.
    await vi.waitFor(() => expect(statusSnapshot(stand)).toMatchObject({ state: 'loaded', pending: 2, scheduled: 1, paused: true }), { timeout: FOLLOW_MS });

    // When the owner resumes and both queued texts are sent.
    await chooseFromMenu(app, PAUSE_ITEM);
    for (const { requestId } of queued) await statusReaches(token, requestId, 'sent', 3 * STATUS_WAIT_MS);

    // Then the menu shows "0 pending · 1 scheduled", and the snapshot is not paused.
    await vi.waitFor(() => expect(statusSectionShown(app)[1]?.line).toBe(countsLine(0, 1)), { timeout: FOLLOW_MS });
    expect(menuShown(app).tooltip).toBe(LINKED_TOOLTIP);
    await vi.waitFor(() => expect(statusSnapshot(stand)).toMatchObject({ state: 'loaded', pending: 0, scheduled: 1, paused: false }), { timeout: FOLLOW_MS });
  }),
);

test('the last sync moves forward when a new message is synced @TS003', { timeout: 60_000 }, () =>
  withSendingApp(async ({ mac, jane, launched: { app } }) => {
    // Given the app linked and synced.
    const stand = openedPopover([statusPanel(app)]);
    const before = await vi.waitFor(() => lastSyncShown(stand), { timeout: FOLLOW_MS });

    // When a new message lands in chat.db and is synced.
    const written = mac.messages.write(jane, { text: 'F023 last sync' });
    await syncedWithinBudget('messages', written.guid, written.writtenAtMs);

    // Then the Status snapshot's last sync is later than before, after the message was written, and the menu shows it.
    await vi.waitFor(
      () => {
        const after = lastSyncShown(stand);
        expect(after).toBeGreaterThan(before);
        expect(after).toBeGreaterThanOrEqual(written.writtenAtMs);
        expect(statusSectionShown(app)[0]?.line).toBe(`Last synced ${shortTime(after)}`);
      },
      { timeout: FOLLOW_MS },
    );
  }),
);

test('a sync error raises the badge only once it persists, and clears when sync recovers @TS004 @happyPath', { timeout: 90_000 }, async () => {
  // The bridge fails sync.pushMessages while `failing`, recording when each failed call came.
  let failing = false;
  const failedAt: number[] = [];
  const failingSync: FetchLike = async (url, init) => {
    if (!failing || !String(url).includes(SYNC_CALL_PATH)) return fetch(url, init);
    failedAt.push(Date.now());
    return new Response('sync unavailable', { status: 503 });
  };
  await withSyncingApp(failingSync, async ({ mac, jane, app }) => {
    const stand = openedPopover([statusPanel(app)]);
    await vi.waitFor(() => expect(app.syncHealth?.lastSyncedAt).toBeDefined(), { timeout: FOLLOW_MS });
    const icons: string[] = [];
    app.onSyncHealth(() => icons.push(menuIconShown(app)));

    // Given one failed pass followed by a confirmed one inside the threshold.
    failing = true;
    mac.messages.write(jane, { text: 'F023 failed once' });
    await vi.waitFor(() => expect(failedAt).toHaveLength(1), { timeout: FOLLOW_MS });
    failing = false;
    const recovered = mac.messages.write(jane, { text: 'F023 recovered at once' });
    await syncedWithinBudget('messages', recovered.guid, recovered.writtenAtMs);
    // Then past the threshold the badge was never raised.
    await delay(SYNC_ERROR_AFTER_MS + MARGIN_MS);
    expect(icons).not.toContain('attention');
    expect(statusSectionShown(app).map(({ line }) => line)).not.toContain(SYNC_ERROR_LINE);

    // When the bridge fails sync again and a new message lands.
    failing = true;
    mac.messages.write(jane, { text: 'F023 failing' });
    await vi.waitFor(() => expect(failedAt).toHaveLength(2), { timeout: FOLLOW_MS });
    // Then before the threshold there is no badge.
    expect(menuIconShown(app)).toBe('solid');
    // And once it passes the icon is attention, with the sync line (which cannot be chosen), the tooltip part and the
    // snapshot's attention entry.
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('attention'), { timeout: SYNC_ERROR_AFTER_MS + MARGIN_MS });
    expect(statusSectionShown(app).slice(2)).toEqual([{ line: SYNC_ERROR_LINE, canBeChosen: false }]);
    expect(menuShown(app).tooltip).toBe(`${LINKED_TOOLTIP}, messages aren’t syncing`);
    await vi.waitFor(() => expect(statusSnapshot(stand)).toMatchObject({ state: 'loaded', attention: [{ id: 'syncError' }] }), { timeout: FOLLOW_MS });

    // When the bridge answers again and a pass is confirmed.
    failing = false;
    const after = mac.messages.write(jane, { text: 'F023 syncing again' });
    await syncedWithinBudget('messages', after.guid, after.writtenAtMs);

    // Then the line, the tooltip part and the attention entry are gone, and the icon is solid.
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('solid'), { timeout: FOLLOW_MS });
    expect(statusSectionShown(app).slice(2)).toEqual([]);
    expect(menuShown(app).tooltip).toBe(LINKED_TOOLTIP);
    await vi.waitFor(() => expect(statusSnapshot(stand)).toMatchObject({ state: 'loaded', attention: [] }), { timeout: FOLLOW_MS });
  });
});

test('a failed send raises the badge until the owner has seen it in History, and a later failure raises it again @TS005 @happyPath', { timeout: 90_000 }, () =>
  withSendingApp(async ({ launched: { app }, messages, token }) => {
    // Given one attempt per send, Messages failing, and the popover's controller running with the History and Status panels.
    await useSendSettings(ONE_ATTEMPT);
    const stand = popoverStandIn([sendHistoryPanel(app), statusPanel(app)]);

    // When a text fails.
    const failure = await failedSend(messages, token);

    // Then the icon is attention, the menu shows the failed-send line (which can be chosen), and the tooltip says so.
    await vi.waitFor(() => expect(menuIconShown(app)).toBe('attention'), { timeout: FOLLOW_MS });
    expect(statusSectionShown(app).slice(2)).toEqual([{ line: FAILED_SEND_LINE, canBeChosen: true }]);
    expect(menuShown(app).tooltip).toBe(`${LINKED_TOOLTIP}, a send failed`);

    // When the owner chooses the line, the popover opens, and once its page is ready it is told to select History.
    await chooseFromMenu(app, FAILED_SEND_LINE, undefined, stand.controller);
    const [window] = stand.windows;
    if (window === undefined) throw new Error('the popover did not open');
    expect(window.sent).toEqual([]);
    window.ready();
    expect(window.snapshots(POPOVER_SELECT_CHANNEL)).toEqual(['send-history']);
    // And the Status panel's snapshot names the failed-send source.
    expect(statusSnapshot(stand)).toMatchObject({ state: 'loaded', attention: [{ id: 'failedSends' }] });

    // When the page says it has shown failures only up to a time before this one, the badge stays.
    expect(await stand.intent(SEND_HISTORY_CHANNELS.seen, { through: new Date(Date.parse(failure) - 1).toISOString() })).toEqual({ ok: true });
    expect(menuIconShown(app)).toBe('attention');
    // When it says it has shown this failure, the badge clears: the icon solid, the line gone.
    await stand.intent(SEND_HISTORY_CHANNELS.seen, { through: failure });
    expect([menuIconShown(app), statusSectionShown(app).slice(2), menuShown(app).tooltip]).toEqual(['solid', [], LINKED_TOOLTIP]);

    // When another text fails later, the badge returns.
    await failedSend(messages, token);
    await vi.waitFor(() => expect(statusSectionShown(app).slice(2)).toEqual([{ line: FAILED_SEND_LINE, canBeChosen: true }]), { timeout: FOLLOW_MS });
    expect(menuIconShown(app)).toBe('attention');
  }),
);

test('a failure seen in History stays seen after a restart, while a newer one raises the badge @TS006', { timeout: 120_000 }, () =>
  withSendingApp(async (sending) => {
    const { launched, messages, token } = sending;
    // Given a failure acknowledged as in TS005.
    await useSendSettings(ONE_ATTEMPT);
    const stand = popoverStandIn([sendHistoryPanel(launched.app)]);
    const failure = await failedSend(messages, token);
    await vi.waitFor(() => expect(statusSectionShown(launched.app).slice(2)).toEqual([{ line: FAILED_SEND_LINE, canBeChosen: true }]), { timeout: FOLLOW_MS });
    stand.controller.open();
    stand.windows[0]?.ready();
    await stand.intent(SEND_HISTORY_CHANNELS.seen, { through: failure });
    expect(statusSectionShown(launched.app).slice(2)).toEqual([]);

    // When the app restarts with the same data folder and links.
    await launched.app.stop();
    await withRestartedApp(sending.keychain, async ({ app }) => {
      const restarted = openedPopover([sendHistoryPanel(app)]);
      await app.start();

      // Then once its history is loaded the badge is not raised for that failure.
      await vi.waitFor(() => expect(historyHolds(restarted, failure)).toBe(true), { timeout: FOLLOW_MS });
      expect([menuIconShown(app), statusSectionShown(app).slice(2)]).toEqual(['solid', []]);

      // When a newer text fails, unseen, the badge is raised.
      await failedSend(messages, token);
      await vi.waitFor(() => expect(statusSectionShown(app).slice(2)).toEqual([{ line: FAILED_SEND_LINE, canBeChosen: true }]), { timeout: FOLLOW_MS });
    }, sending.options);
  }),
);

test('the Status panel says not linked before link, follows the app once linked, and not linked after sign-out @TS007', { timeout: 60_000 }, () =>
  withLaunchedApp(async (launched, keychain) => {
    // Given the popover's controller with the Status panel, before link.
    const stand = openedPopover([statusPanel(launched.app)]);
    expect(statusSnapshot(stand)).toEqual({ state: 'notLinked' });

    // When the app links (with no message sync, so no last sync).
    await linkOwner(launched);

    // Then its snapshot is loaded, with nothing pending or scheduled, not paused, and no attention source.
    await vi.waitFor(() => expect(statusSnapshot(stand)).toEqual({ ...HEALTHY_SNAPSHOT, lastSyncAt: null }), { timeout: FOLLOW_MS });

    // When the bridge ends the app's sign-in, it says it is not linked again.
    await deleteClientRecord(await registeredClientId(keychain));
    await waitForMenuLines(launched.app, ['Signed out', 'The bridge ended this sign-in.'], SIGN_OUT_WAIT_MS);
    await vi.waitFor(() => expect(statusSnapshot(stand)).toEqual({ state: 'notLinked' }), { timeout: FOLLOW_MS });
  }),
);

test('the popover\'s preload names the Status panel\'s channel and the Send History panel\'s seen intent @TS007', () => {
  const preload = readFileSync(PRELOAD, 'utf8');
  expect([...Object.values(STATUS_CHANNELS), SEND_HISTORY_CHANNELS.seen].filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});

/** Runs the body on a fixture Mac with a chat with Jane and the app linked, syncing through this fetch, with the sync error threshold shortened. */
async function withSyncingApp(fetch: FetchLike, body: (syncing: Syncing) => Promise<void>): Promise<void> {
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const messageSync = { ...mac.appOptions.messageSync, syncErrorAfterMs: SYNC_ERROR_AFTER_MS };
    await withLaunchedApp(
      async (launched) => {
        await linkOwner(launched);
        await body({ mac, jane, app: launched.app });
      },
      { messageSync, fetch },
    );
  });
}

/** Messages fails the next send; a text is queued and fails; resolves with when it failed (the bridge's updatedAt). */
async function failedSend(messages: Pick<FakeMessages, 'plan'>, token: string): Promise<string> {
  messages.plan = ['fails'];
  const request = await queueSend(token, JANE);
  const { updatedAt } = await statusReaches(token, request.requestId, 'failed');
  if (updatedAt === null) throw new Error('the failed send has no updatedAt');
  return updatedAt;
}

/** The last Status snapshot the popover's open window was sent. */
function statusSnapshot(stand: PopoverStandIn): StatusSnapshot | undefined {
  return latestSnapshot(stand, STATUS_CHANNELS.snapshot) as StatusSnapshot | undefined;
}

/** The last sync the latest Status snapshot shows, in epoch ms; throws until it is loaded with one. */
function lastSyncShown(stand: PopoverStandIn): number {
  const snapshot = statusSnapshot(stand);
  if (snapshot?.state !== 'loaded' || snapshot.lastSyncAt === null) throw new Error('no last sync shown yet');
  return Date.parse(snapshot.lastSyncAt);
}

/** Whether the latest Send History snapshot is loaded and holds a failure updated at this time. */
function historyHolds(stand: PopoverStandIn, failedAt: string): boolean {
  const snapshot = latestSnapshot(stand, SEND_HISTORY_CHANNELS.snapshot) as { state: string; sends?: { status: string; updatedAt: string | null }[] } | undefined;
  return snapshot?.sends?.some(({ status, updatedAt }) => status === 'failed' && updatedAt === failedAt) ?? false;
}
