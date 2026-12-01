// F005 TSM004, signed out: when the bridge ends the app's sign-in (F004's revoke of its registration, done here as an
// administrator), the texts that arrive wait while the app is signed out, the app makes no sync call meanwhile, and
// once the owner signs in again (F003's browser sign-in) every one of them reaches the cloud copy once, in order. The
// Mac is a fixture and the app's calls go through F003's stand-in in front of the bridge, which records each sync call,
// with the safety poll lengthened beyond the scenario, as in TSM004 (sync-call-record's withRecordedLinkedApp). The
// cloud copy is read as an administrator.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { deleteClientRecord, ownerIdToken } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import {
  approveOnConsentPage,
  BRIDGE_ENDED_DETAIL,
  caughtUp,
  chooseFromMenu,
  cloudCopy,
  EMULATOR_TOKEN_LIFETIME_S,
  menuActionsShown,
  menuShown,
  onlyPageOpenedAfter,
  readAppItem,
  registeredClientId,
  snapshotsWithAGap,
  syncedWithinBudget,
  UNFINISHED_SIGN_IN_TIMEOUT_MS,
  waitForMenuLines,
  watchCloudCopy,
} from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

// "Within one access-token lifetime": the emulator bridge's access-token lifetime.
const ONE_LIFETIME_MS = EMULATOR_TOKEN_LIFETIME_S * 1_000;
// The texts that arrive once the app is signed out, after the one sent at the revoke.
const SIGNED_OUT_TEXT_COUNT = 20;
// How long the test lets the signed-out app sit with the new rows before checking none of them is in the cloud copy.
const SIGNED_OUT_CHECK_MS = 10_000;
// From the new sign-in, every text written since the revoke is in the cloud copy within this long.
const CATCH_UP_BUDGET_MS = 15_000;
// Linking, one access-token lifetime, the signed-out check, the new sign-in and the catch-up budget, with room to spare.
const SIGNED_OUT_TEST_TIMEOUT_MS = 60_000;

test(
  'when the bridge ends the app\'s sign-in, texts wait while it is signed out and all arrive once the owner signs in again @TS014 @errorPath',
  { timeout: SIGNED_OUT_TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge on the emulator suite behind its public address (through the test's stand-in, which records the
    // app's sync calls), with an empty cloud copy.
    // And the owner's account exists and is enabled (the suite's emulator owner).
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, syncCalls, launched, keychain }) => {
      const { app, browser } = launched;
      const opensAfterSignIn = browser.opened.length;
      // And "+15551234567" texted the owner "Before the sign-out", which is in the cloud copy.
      const before = mac.messages.write(jane, { text: 'Before the sign-out' });
      const { document: beforeStored } = await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      // And a test reader is watching the cloud copy.
      const reader = await watchCloudCopy();
      try {
        // When the app's registration is revoked at the bridge.
        const signedOut = whenSignedOut(app);
        const revokedAtMs = Date.now();
        await deleteClientRecord(await registeredClientId(keychain));
        // And "+15551234567" texts the owner "Sent at the revoke".
        const texts = [mac.messages.write(jane, { text: 'Sent at the revoke' })];
        // Then within one access-token lifetime the menu shows "Signed out" with the detail "The bridge ended this
        // sign-in." and the action "Sign In…".
        await waitForMenuLines(app, ['Signed out', BRIDGE_ENDED_DETAIL], ONE_LIFETIME_MS);
        expect(Date.now() - revokedAtMs).toBeLessThan(ONE_LIFETIME_MS);
        expect(menuActionsShown(app)).toEqual(['Sign In…']);
        const signedOutAtMs = await signedOut;
        // And the Keychain no longer holds the app's tokens.
        expect(await readAppItem(keychain)).toBeUndefined();

        // When 20 more texts arrive in that chat.
        for (let index = 0; index < SIGNED_OUT_TEXT_COUNT; index += 1) {
          texts.push(mac.messages.write(jane, { text: `Signed-out text ${index + 1}` }));
        }
        // Then after 10 seconds none of the 21 texts written since the revoke is in the cloud copy.
        await delay(SIGNED_OUT_CHECK_MS);
        expect([...(await cloudCopy('messages')).keys()]).toEqual([before.guid]);
        // And the app has made no sync call since the menu showed "Signed out".
        expect(syncCalls.calls.filter(({ atMs }) => atMs >= signedOutAtMs).map(({ rowids }) => rowids)).toEqual([]);

        // When the owner chooses "Sign In…" from the menu and signs in with their Google account.
        const signingIn = chooseFromMenu(app, 'Sign In…');
        const consentUrl = await vi.waitFor(() => onlyPageOpenedAfter(browser, opensAfterSignIn), { timeout: UNFINISHED_SIGN_IN_TIMEOUT_MS });
        await approveOnConsentPage(await (await fetch(consentUrl)).text(), await ownerIdToken());
        await signingIn;
        const linkedAtMs = Date.now();
        // Then the menu shows "Linked".
        expect(menuShown(app).lines[0]).toBe('Linked');
        // And within 15 seconds the cloud copy holds all 21 texts written since the revoke, each exactly once under
        // its Messages ID.
        const messages = await caughtUp(reader, texts, linkedAtMs, CATCH_UP_BUDGET_MS);
        expect([...messages.keys()].sort()).toEqual([before, ...texts].map(({ guid }) => guid).sort());
        expect(texts.filter(({ guid }) => reader.added.get(guid) !== 1)).toEqual([]);
        // And the test reader never saw a text appear before every earlier-written text was present.
        expect(snapshotsWithAGap(reader, [before, ...texts])).toEqual([]);
        // And "Before the sign-out" is still stored exactly once, with the same updatedAt as before the revoke.
        expect(reader.added.get(before.guid)).toBe(1);
        expect(messages.get(before.guid)?.['updatedAt']).toEqual(beforeStored['updatedAt']);
      } finally {
        await reader.close();
      }
    });
  },
);

// When the app first publishes Signed out from now on, which the menu shows from that moment.
function whenSignedOut(app: BridgeApp): Promise<number> {
  return new Promise((resolve) => {
    const stopListening = app.onStatus(({ state }) => {
      if (state !== 'signedOut') return;
      stopListening();
      resolve(Date.now());
    });
  });
}
