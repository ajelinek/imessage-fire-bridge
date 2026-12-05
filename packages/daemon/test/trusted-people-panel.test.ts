// F018 TS007-TS009 (Mac side): the tray popover's Trusted People panel, on the emulator bridge with a linked app (a
// fixture Mac and a Messages stand-in, send-support.ts, so nothing runs the real osascript); the popover's controller runs
// on window and IPC stand-ins (popover-support.ts) with the real panel on the linked app. Its snapshot is the bridge's own
// trusted list (trusted.list); the owner's add, edit and remove reach the bridge through the app, and each answer is
// followed by a new snapshot. A refusal reaches the owner as a fixed message, a malformed intent never reaches the bridge,
// an intent from another sender changes nothing, and outside Linked the panel says it is not linked.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { TrustedPeople } from '../../function/src/trusted-people.js';
import { deleteClientRecord, deleteDocuments, requestTrpc, systemDocument } from '../../function/test/support.js';
import { TRUSTED_PEOPLE_CHANNELS, trustedPeoplePanel, type TrustedPeopleSnapshot } from '../src/trusted-people-panel.js';
import { popoverStandIn, type PopoverStandIn } from './popover-support.js';
import { withSendingApp } from './send-support.js';
import { EMULATOR_TOKEN_LIFETIME_S, registeredClientId, waitForMenuLines, withLaunchedApp } from './support.js';

const PRELOAD = join(import.meta.dirname, '..', 'src', 'popover-preload.cts');
const JANE_PHONE = '+15551234567';
const CHECK = 'Enter a full name and at least one valid phone number or email.';
const DUPLICATE = 'That phone number or email is already on the list.';
// How long a snapshot takes to follow a change at the bridge (the answer, then the list fetch).
const SNAPSHOT_WAIT_MS = 10_000;
// The app signs out within one access-token lifetime of its registration being deleted, and a little more.
const SIGN_OUT_WAIT_MS = 3 * EMULATOR_TOKEN_LIFETIME_S * 1_000;

test('the owner opens the popover and adds a trusted person @TS007 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    // Given the popover is open on the linked app: its snapshot is the bridge's (empty) list.
    await clearTrustedPeople();
    const stand = openPopover(app);
    await snapshotIsBridgeList(stand, token, 0);

    // When the owner adds Jane with a phone number in a loose form.
    const answer = await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'Jane Doe', phone: '(555) 123-4567', email: '' });

    // Then it is added, the bridge holds her normalized entry, and a new snapshot including her arrives without reopening.
    expect(answer).toEqual({ ok: true, message: 'Added' });
    const listed = await snapshotIsBridgeList(stand, token, 1);
    expect(listed.people[0]).toMatchObject({ fullName: 'Jane Doe', phone: JANE_PHONE, email: null });
  }),
);

test('the owner edits and removes a trusted person @TS008 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ launched: { app }, token }) => {
    // Given Jane is on the list and the popover is open.
    await clearTrustedPeople();
    const stand = openPopover(app);
    await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'Jane Doe', phone: JANE_PHONE });
    const [jane] = (await snapshotIsBridgeList(stand, token, 1)).people;

    // When the owner renames her and adds her email.
    const saved = await stand.intent(TRUSTED_PEOPLE_CHANNELS.update, { id: jane?.id, fullName: 'Jane Q. Doe', phone: JANE_PHONE, email: 'Jane@Example.com' });

    // Then it is saved, and the bridge holds the change.
    expect(saved).toEqual({ ok: true, message: 'Saved' });
    expect((await snapshotIsBridgeList(stand, token, 1)).people[0]).toEqual({ ...jane, fullName: 'Jane Q. Doe', email: 'jane@example.com' });

    // When the owner removes her, she is removed, the bridge no longer has her, and the next snapshot drops her.
    expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.remove, { id: jane?.id })).toEqual({ ok: true, message: 'Removed' });
    await snapshotIsBridgeList(stand, token, 0);
  }),
);

test('refusals and guards reach the owner as clear messages @TS009 @errorPath', { timeout: 60_000 }, async () => {
  // Before the app is linked, the panel says it is not linked and an intent answers so.
  await withLaunchedApp(async ({ app }) => {
    const stand = openPopover(app);
    expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' });
    expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'Jane Doe', phone: JANE_PHONE })).toEqual({ ok: false, message: expect.stringMatching(/linked/i) });
  });

  // The calls that would change the list (the panel's own trusted.list refetches are left out).
  const trustedChanges: string[] = [];
  const fetch: FetchLike = (url, init) => {
    if (/\/trpc\/trusted\.(?:add|update|remove)\b/.test(String(url))) trustedChanges.push(String(url));
    return globalThis.fetch(url, init);
  };
  await withSendingApp(
    async ({ launched: { app }, keychain, token }) => {
      // Given Jane is on the list and the popover is open.
      await clearTrustedPeople();
      const stand = openPopover(app);
      await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'Jane Doe', phone: JANE_PHONE });
      const before = await snapshotIsBridgeList(stand, token, 1);

      // An add with neither phone nor email answers the check message, and a duplicate phone that it is on the list.
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'No Contact', phone: ' ', email: '' })).toEqual({ ok: false, message: CHECK });
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 'Copy Cat', phone: '555-123-4567' })).toEqual({ ok: false, message: DUPLICATE });

      // A malformed intent answers the check message without a bridge call.
      const changes = trustedChanges.length;
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.add, { fullName: 7, phone: JANE_PHONE })).toEqual({ ok: false, message: CHECK });
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.remove, { id: 7 })).toEqual({ ok: false, message: CHECK });
      expect(trustedChanges.length).toBe(changes);

      // An intent from another sender is refused.
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.remove, { id: before.people[0]?.id }, {})).toEqual({ ok: false, message: expect.any(String) });

      // And the bridge's list is unchanged.
      expect(await bridgeList(token)).toEqual(before);

      // When the bridge ends the app's sign-in, the panel says it is not linked, and an intent answers so.
      await deleteClientRecord(await registeredClientId(keychain));
      await waitForMenuLines(app, ['Signed out', 'The bridge ended this sign-in.'], SIGN_OUT_WAIT_MS);
      await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' }), { timeout: SNAPSHOT_WAIT_MS });
      expect(await stand.intent(TRUSTED_PEOPLE_CHANNELS.remove, { id: before.people[0]?.id })).toEqual({ ok: false, message: expect.stringMatching(/linked/i) });
    },
    { fetch },
  );

  // And the popover's preload names the panel's channels.
  const preload = readFileSync(PRELOAD, 'utf8');
  expect(Object.values(TRUSTED_PEOPLE_CHANNELS).filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});

/** The popover with the Trusted People panel on this app, opened and its page ready. */
function openPopover(app: Parameters<typeof trustedPeoplePanel>[0]): PopoverStandIn {
  const stand = popoverStandIn([trustedPeoplePanel(app)]);
  stand.controller.open();
  stand.windows[0]?.ready();
  return stand;
}

/** The last Trusted People snapshot the popover's open window was sent. */
function latestSnapshot(stand: PopoverStandIn): TrustedPeopleSnapshot | undefined {
  return stand.windows.at(-1)?.snapshots(TRUSTED_PEOPLE_CHANNELS.snapshot).at(-1) as TrustedPeopleSnapshot | undefined;
}

/** The bridge's trusted list, read as the Mac app reads it. */
async function bridgeList(token: string): Promise<TrustedPeople> {
  const response = await requestTrpc(token, 'trusted.list', undefined, { query: true });
  expect(response.status).toBe(200);
  return ((await response.json()) as { result: { data: TrustedPeople } }).result.data;
}

/** Waits until the latest snapshot is loaded with this many people, exactly as the bridge lists them now: that list. */
function snapshotIsBridgeList(stand: PopoverStandIn, token: string, count: number): Promise<TrustedPeople> {
  return vi.waitFor(
    async () => {
      const listed = await bridgeList(token);
      expect(listed.people).toHaveLength(count);
      expect(latestSnapshot(stand)).toEqual({ state: 'loaded', ...listed });
      return listed;
    },
    { timeout: SNAPSHOT_WAIT_MS, interval: 100 },
  );
}

/** Empties the bridge's trusted list, now and once the test finishes. */
async function clearTrustedPeople(): Promise<void> {
  const clear = async () => {
    const stored = await systemDocument('trustedUsers');
    if (stored !== undefined) await deleteDocuments([stored]);
  };
  onTestFinished(clear);
  await clear();
}
