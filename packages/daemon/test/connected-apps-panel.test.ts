// The tray popover's Connected Apps panel, on the emulator bridge with a linked app; the popover's controller runs on
// window and IPC stand-ins (popover-support.ts) with the real panel on the linked app. Its snapshot is the bridge's own
// list (apps.list), this Mac marked; a revoke reaches the bridge through the app (apps.revoke) and is followed by a new
// snapshot. Revoking another app ends its sign-in at once while the others keep working; revoking this Mac signs the
// app out as when the bridge ends its sign-in. Failures reach the owner as fixed lines, and a malformed intent never
// reaches the bridge. The bridge stand-in (bridge-stand-in.ts) refuses or expires the revoke call where a step says so.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ConnectedApp } from '../../function/src/api-contract.js';
import {
  authorizeWith,
  callTool,
  clearClientRecords,
  clientRecordId,
  deleteClientRecord,
  EMULATOR_OWNER_UID,
  exchangeForTokens,
  expectNotSignedIn,
  expectSignedOut,
  jwtPayload,
  ownerIdToken,
  refresh,
  refreshTokens,
  registerClient,
  requestFirebaseToken,
} from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { CONNECTED_APPS_CHANNELS, connectedAppsPanel, type ConnectedAppsSnapshot } from '../src/connected-apps-panel.js';
import { latestSnapshot as latestOn, openedPopover, type PopoverStandIn } from './popover-support.js';
import {
  APP_NAME,
  BRIDGE_ENDED_DETAIL,
  bridgeLogSince,
  bridgeLogSize,
  callsTo,
  expectLinkClosed,
  expectRefusedWhileUnexpired,
  expectStillWorks,
  linkOwner,
  menuActionsShown,
  menuShown,
  readAppItem,
  registeredClientId,
  signIn,
  storedTokens,
  switchableBridge,
  TOKEN_ENDPOINT_PATH,
  waitForNewTokens,
  withLaunchedApp,
} from './support.js';

const PRELOAD = join(import.meta.dirname, '..', 'src', 'popover-preload.cts');
const REVOKE_PATH = '/trpc/apps.revoke';
const REVOKED = { ok: true, message: 'Revoked' };
const TRY_AGAIN = { ok: false, message: 'That didn’t work. Try again.' };
const NO_LONGER_CONNECTED = { ok: true, message: 'This app is no longer connected.' };
const UNREACHABLE = { ok: false, message: 'Couldn’t reach the bridge. Try again in a moment.' };
const NOT_LINKED = { ok: false, message: expect.stringMatching(/linked/i) as unknown };
// How long a snapshot takes to follow a change at the bridge (the answer, then the list fetch).
const SNAPSHOT_WAIT_MS = 10_000;

test('while linked, the panel lists every connected app, this Mac marked @P1 @happyPath', async () => {
  // Given Claude and Claude Code are connected.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  await signIn(await registerClient('Claude'), idToken);
  await signIn(await registerClient('Claude Code'), idToken);

  await withLaunchedApp(async (launched) => {
    // When the app is linked and the owner opens the popover.
    await linkOwner(launched);
    const stand = openPopover(launched.app);

    // Then the panel lists Claude, Claude Code and this Mac, only this Mac marked as the caller.
    const apps = await waitForListed(stand, 3);
    expect(apps.map(({ name, isThisCaller }) => [name, isThisCaller])).toEqual(
      expect.arrayContaining([
        ['Claude', false],
        ['Claude Code', false],
        [APP_NAME, true],
      ]),
    );
  });
});

test('revoking another app ends its sign-in at once while every other app keeps working @P2 @happyPath', async () => {
  // Given Claude and Claude Code are connected.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const claudeId = await registerClient('Claude');
  const claudeFirst = await signIn(claudeId, idToken);
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeFirst = await signIn(claudeCodeId, idToken);

  await withLaunchedApp(async (launched) => {
    // And the app is linked and the popover lists all three.
    await linkOwner(launched);
    const stand = openPopover(launched.app);
    await waitForListed(stand, 3);
    const logOffset = await bridgeLogSize();
    // And Claude and Claude Code have just refreshed and each holds an access token that has not expired.
    const claude = await refreshTokens(claudeId, claudeFirst.refresh_token);
    const claudeCode = await refreshTokens(claudeCodeId, claudeCodeFirst.refresh_token);

    // When the owner revokes Claude.
    const answer = await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeId) });

    // Then it is revoked, and Claude's unexpired access token and its refresh token are refused at once.
    expect(answer).toEqual(REVOKED);
    await expectRefusedWhileUnexpired(claude.access_token);
    await expectSignedOut(await refresh(claudeId, claude.refresh_token));
    // And the list refetches without Claude.
    expect((await waitForListed(stand, 2)).map(({ name }) => name).sort()).toEqual(['Claude Code', APP_NAME]);
    // And Claude Code still works as the owner, and the app is still linked.
    expect(await callTool(claudeCode.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
    await expectStillWorks(claudeCodeId, claudeCode.refresh_token);
    expect(menuShown(launched.app).lines[0]).toBe('Linked');
    // And the bridge's log names Claude's registration as revoked and holds none of Claude's tokens.
    await vi.waitFor(() => expect(bridgeLogSince(logOffset)).resolves.toContain(`revoked: client=${claudeId} record=${clientRecordId(claudeId)}`), { timeout: SNAPSHOT_WAIT_MS });
    const log = await bridgeLogSince(logOffset);
    for (const token of [claudeFirst.access_token, claudeFirst.refresh_token, claude.access_token, claude.refresh_token]) expect(log).not.toContain(token);
  });
});

test('revoking this Mac signs the app out at once and ends its Firebase session @P3 @happyPath', async () => {
  await clearClientRecords();
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeFirst = await signIn(claudeCodeId, await ownerIdToken());

  await withLaunchedApp(async (launched, keychain) => {
    // Given the app is linked, holds an unexpired access token, and the popover lists this Mac.
    const { app } = launched;
    await linkOwner(launched);
    const stand = openPopover(app);
    const thisMac = (await waitForListed(stand, 2)).find(({ isThisCaller }) => isThisCaller);
    const held = (await waitForNewTokens(keychain, await storedTokens(keychain))).tokens;
    const revokedClientId = await registeredClientId(keychain);

    // When the owner revokes this Mac.
    const answer = await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: thisMac?.id });

    // Then it is signed out: the menu shows Signed out, the bridge ended this sign-in, with "Sign In…".
    expect(answer).toEqual({ ok: true, message: 'Signed out' });
    expect(menuShown(app).lines).toEqual(['Signed out', BRIDGE_ENDED_DETAIL]);
    expect(menuActionsShown(app)).toEqual(['Sign In…']);
    // And the panel says the Mac is not linked.
    await vi.waitFor(() => expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' }));
    // And the access token it held, still unexpired, gets no Firebase sign-in token, and its refresh token is refused.
    expectNotSignedIn(await requestFirebaseToken(held.access_token));
    expect(Number(jwtPayload(held.access_token)['exp']) * 1_000).toBeGreaterThan(Date.now());
    await expectSignedOut(await refresh(revokedClientId, held.refresh_token));
    // And its Firebase session's outbox reads have ended, and the Keychain holds nothing for the app.
    await expectLinkClosed(app);
    expect(await readAppItem(keychain)).toBeUndefined();
    // And Claude Code still works as the owner.
    await expectStillWorks(claudeCodeId, claudeCodeFirst.refresh_token);
    // And once all that has settled, no second sign-out raced it: the bridge still ended this sign-in, and no refresh failed.
    expect(menuShown(app).lines).toEqual(['Signed out', BRIDGE_ENDED_DETAIL]);
    expect(launched.errors.filter((line) => line.startsWith('refreshing the bridge session'))).toEqual([]);
  });
});

test('a revoked app that signs in again is listed again @P4 @happyPath', async () => {
  await clearClientRecords();
  const idToken = await ownerIdToken();
  const claudeCodeId = await registerClient('Claude Code');
  await signIn(claudeCodeId, idToken);

  await withLaunchedApp(async (launched) => {
    // Given the owner has revoked Claude Code from the panel.
    await linkOwner(launched);
    const stand = openPopover(launched.app);
    await waitForListed(stand, 2);
    expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeCodeId) })).toEqual(REVOKED);
    await waitForListed(stand, 1);

    // When Claude Code signs in again with its existing registration, and the owner refreshes the panel.
    await exchangeForTokens(claudeCodeId, await authorizeWith(claudeCodeId, idToken));
    await stand.intent(CONNECTED_APPS_CHANNELS.refresh, undefined);

    // Then the panel lists it again.
    expect((await waitForListed(stand, 2)).map(({ name }) => name).sort()).toEqual(['Claude Code', APP_NAME]);
  });
});

test('failures reach the owner as fixed lines, and a malformed intent never reaches the bridge @P5 @errorPath', { timeout: 60_000 }, async () => {
  // Before the app is linked, the panel says it is not linked and a revoke answers so.
  await withLaunchedApp(async ({ app }) => {
    const stand = openPopover(app);
    expect(latestSnapshot(stand)).toEqual({ state: 'notLinked' });
    expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: 'a'.repeat(64) })).toEqual(NOT_LINKED);
  });

  await clearClientRecords();
  const idToken = await ownerIdToken();
  const claudeId = await registerClient('Claude');
  await signIn(claudeId, idToken);
  const claudeCodeId = await registerClient('Claude Code');
  await signIn(claudeCodeId, idToken);
  const bridge = await switchableBridge();
  await withLaunchedApp(
    async (launched, keychain) => {
      await linkOwner(launched);
      const stand = openPopover(launched.app);
      await waitForListed(stand, 3);

      // A malformed intent answers that it didn't work, without a bridge call, as does one from another sender.
      const calls = callsTo(bridge, REVOKE_PATH);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: 7 })).toEqual(TRY_AGAIN);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, 'not an object')).toEqual(TRY_AGAIN);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeId) }, {})).toEqual({ ok: false, message: expect.any(String) });
      expect(callsTo(bridge, REVOKE_PATH)).toBe(calls);

      // An id the bridge refuses as malformed answers that it didn't work; one it no longer holds is already gone, and
      // the list drops it.
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: 'not-a-record-id' })).toEqual(TRY_AGAIN);
      await deleteClientRecord(claudeCodeId);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeCodeId) })).toEqual(NO_LONGER_CONNECTED);
      expect((await waitForListed(stand, 2)).map(({ name }) => name).sort()).toEqual(['Claude', APP_NAME]);
      expect(menuShown(launched.app).lines[0]).toBe('Linked');

      // A revoke that cannot reach the bridge answers so, and revokes nothing.
      bridge.stopAnswering(REVOKE_PATH);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeId) })).toEqual(UNREACHABLE);
      bridge.answerAgain();
      expect((await waitForListed(stand, 2)).map(({ name }) => name).sort()).toEqual(['Claude', APP_NAME]);

      // A revoke refused because the session expired is made again after a silent session renewal.
      const before = await storedTokens(keychain);
      const revokeCalls = callsTo(bridge, REVOKE_PATH);
      bridge.answerOnceAsExpiredSession(REVOKE_PATH);
      expect(await stand.intent(CONNECTED_APPS_CHANNELS.revoke, { id: clientRecordId(claudeId) })).toEqual(REVOKED);
      expect(callsTo(bridge, REVOKE_PATH)).toBe(revokeCalls + 2);
      const [refused, repeated] = bridge.calledPaths.flatMap((path, at) => (path === REVOKE_PATH ? [at] : [])).slice(revokeCalls);
      expect(bridge.calledPaths.slice(refused, repeated)).toContain(TOKEN_ENDPOINT_PATH);
      expect((await storedTokens(keychain)).refresh_token).not.toBe(before.refresh_token);
      await waitForListed(stand, 1);
      expect(menuShown(launched.app).lines[0]).toBe('Linked');
    },
    { fetch: bridge.fetch },
  );

  // And the popover's preload names the panel's channels.
  const preload = readFileSync(PRELOAD, 'utf8');
  expect(Object.values(CONNECTED_APPS_CHANNELS).filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});

/** The popover with the Connected Apps panel on this app, opened and its page ready. */
function openPopover(app: BridgeApp): PopoverStandIn {
  return openedPopover([connectedAppsPanel(app)]);
}

/** The last Connected Apps snapshot the popover's open window was sent. */
function latestSnapshot(stand: PopoverStandIn): ConnectedAppsSnapshot | undefined {
  return latestOn(stand, CONNECTED_APPS_CHANNELS.snapshot) as ConnectedAppsSnapshot | undefined;
}

/** Waits until the latest snapshot is loaded with this many apps: those apps. */
function waitForListed(stand: PopoverStandIn, count: number): Promise<ConnectedApp[]> {
  return vi.waitFor(
    () => {
      const snapshot = latestSnapshot(stand);
      expect(snapshot?.state === 'loaded' ? snapshot.apps : undefined).toHaveLength(count);
      return snapshot?.state === 'loaded' ? snapshot.apps : [];
    },
    { timeout: SNAPSHOT_WAIT_MS, interval: 100 },
  );
}
