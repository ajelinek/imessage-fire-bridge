// F004 TSM002: the owner revokes a connected app from its row's submenu in the linked app's menu. "Claude" connects by
// its published identity (served by the Hosting emulator) and "Claude Code" registers itself, both through the F002
// sign-in. The confirmation alert is a test stand-in, and the bridge's answer to the revoke is held in front of the
// Hosting emulator until the step releases it. The bridge's log is the emulator run's firebase-debug.log.
// "An access token that has not expired": Claude's is captured by the refresh just before the revoke starts and checked
// straight after the bridge confirms it, with no pause between, so it is still inside the emulator's 5 s lifetime.
// Revoking this Mac's own row (@TS005) signs the app out as when the bridge ends its sign-in; the access token checked
// there is the one the app's latest refresh saved just before the revoke starts.
// F004 TSM003 (@TS006): a revoked app signs in again on the consent page with its existing identity, and the app's next
// bridge-session refresh (the least gap between list fetches shortened, as in TS003) lists it again.
import { expect, test, vi } from 'vitest';
import {
  approveAuthorization,
  callTool,
  clearClientRecords,
  clientRecords,
  EMULATOR_OWNER_UID,
  exchangeForTokens,
  expectInvalidGrant,
  expectInvalidToken,
  expectNotSignedIn,
  jwtPayload,
  ownerIdToken,
  postMcp,
  PUBLIC_BASE_URL,
  REDIRECT_URI,
  refresh,
  refreshTokens,
  registerClient,
  requestFirebaseToken,
  SIGNED_OUT_DESCRIPTION,
  startAuthorization,
} from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { bridgeTarget } from '../src/bridge.js';
import { fetchConnectedApps } from '../src/connected-apps.js';
import {
  alertStandIn,
  appRowsShown,
  approveOnConsentPage,
  bridgeLogSince,
  bridgeLogSize,
  chooseFromMenu,
  CLAUDE_ID,
  EMULATOR_TOKEN_LIFETIME_S,
  expectConsentPageShowsAppName,
  expectLinkClosed,
  expectSendRequestWithinBudget,
  linkOwner,
  LIST_WAIT_MS,
  MENU_DATES,
  menuActionsShown,
  menuLinesShown,
  menuShown,
  onlyPageOpenedAfter,
  readAppItem,
  REFRESH_WAIT_MS,
  registeredClientId,
  signIn,
  storedTokens,
  switchableBridge,
  UNFINISHED_SIGN_IN_TIMEOUT_MS,
  waitForAppRows,
  waitForNewTokens,
  withLaunchedApp,
  type AlertStandIn,
  type MenuLine,
} from './support.js';

const REVOKE_PATH = '/connected-apps/revoke';
const THIS_MAC_ROW = 'iMessage Fire Bridge for Mac — this Mac';
const CLAUDE_ROW = 'Claude — used in the last hour';
const CLAUDE_CODE_ROW = 'Claude Code — used in the last hour';
// The menu drops the revoked row, and the bridge's log line lands, within this long of the bridge's answer.
const AFTER_REVOKE_WAIT_MS = 2_000;
// The name this app registers with, as the bridge lists it.
const THIS_MAC_NAME = 'iMessage Fire Bridge for Mac';
// "Within one access-token lifetime": the emulator bridge's access-token lifetime.
const ONE_LIFETIME_MS = EMULATOR_TOKEN_LIFETIME_S * 1_000;
// Linking, a revoke, then signing in again and waiting for a send request or a bridge-session refresh (the suite
// default is 20 s).
const RELINK_TEST_TIMEOUT_MS = 30_000;
// The least gap between list fetches in TS006: under the emulator's 2.5 s refresh period, so the bridge-session refresh
// after the new sign-in refetches the list.
const SHORT_FETCH_GAP_MS = 1_000;

// TS006's examples: each app's name, how it identifies itself, and how it gets the identity it signs in with.
const RETURNING_APPS = [
  { name: 'Claude', kind: 'publishes its identity document', identity: async () => CLAUDE_ID },
  { name: 'Claude Code', kind: 'registered itself', identity: () => registerClient('Claude Code') },
];

test('revoking another app signs it out everywhere at once while every other app keeps working @TS004 @happyPath', async () => {
  // Given the bridge is running on the emulator suite behind its public address.
  await clearClientRecords();
  const idToken = await ownerIdToken();
  // And Claude and Claude Code are connected.
  const claudeFirst = await signIn(CLAUDE_ID, idToken);
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeFirst = await signIn(claudeCodeId, idToken);
  const bridge = await switchableBridge();
  const alerts = alertStandIn();

  await withLaunchedApp(
    async (launched) => {
      const { app } = launched;
      // And the app is linked as the owner.
      await linkOwner(launched);
      // (Claude Code signed in last, so it is listed first.)
      await waitForAppRows(app, [CLAUDE_CODE_ROW, CLAUDE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      const othersBefore = appRowsShown(app).filter(({ line }) => line !== CLAUDE_ROW);
      const claudeRecordId = listedId(app, 'Claude');
      const logOffset = await bridgeLogSize();
      // And Claude and Claude Code have just refreshed and each holds an access token that has not expired.
      const claude = await refreshTokens(CLAUDE_ID, claudeFirst.refresh_token);
      const claudeCode = await refreshTokens(claudeCodeId, claudeCodeFirst.refresh_token);
      const held = bridge.holdAnswers(REVOKE_PATH);

      // When the owner chooses "Revoke…" in Claude's submenu.
      const revoking = chooseFromMenu(app, CLAUDE_ROW, 'Revoke…');
      // Then a confirmation alert shows the message "Revoke “Claude”?", its detail, and its buttons "Revoke", the
      // default, and "Cancel", the cancel button.
      await expectRevokeAlert(
        alerts,
        'Revoke “Claude”?',
        'Claude is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again.',
      );

      // When the owner chooses "Revoke" while the revoke is in flight.
      alerts.choose('Revoke');
      await held.answered;
      // Then Claude's row reads "Claude — revoking…", cannot be chosen and opens no submenu.
      await vi.waitFor(() => expect(appRowsShown(app)).toContainEqual({ line: 'Claude — revoking…', canBeChosen: false }));

      // When the bridge confirms the revoke.
      held.release();
      await revoking;
      // Then the menu no longer lists Claude.
      await waitForAppRows(app, [CLAUDE_CODE_ROW, THIS_MAC_ROW], AFTER_REVOKE_WAIT_MS);
      // And Claude's next tool call, made with its unexpired access token, is told to sign in and is pointed to the
      // bridge's resource metadata.
      expectInvalidToken(await postMcp(`Bearer ${claude.access_token}`));
      expect(Number(jwtPayload(claude.access_token)['exp']) * 1_000).toBeGreaterThan(Date.now());
      // And the menu still lists "Claude Code" and "iMessage Fire Bridge for Mac — this Mac" with the same last-used
      // text as before.
      expect(appRowsShown(app)).toEqual(othersBefore);
      // And Claude's next refresh is refused with a sign-in failure saying the owner signed it out and it must sign in again.
      await expectSignedOutRefresh(CLAUDE_ID, claude.refresh_token);
      // And Claude Code's next tool call confirms the caller is the owner, and its next refresh gives it working tokens.
      expect(await callTool(claudeCode.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
      const claudeCodeNext = await refreshTokens(claudeCodeId, claudeCode.refresh_token);
      expect(await callTool(claudeCodeNext.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
      // And the menu still shows "Linked", and an open send request created now reaches the app within 2 seconds.
      expect(menuShown(app).lines[0]).toBe('Linked');
      await expectSendRequestWithinBudget(app);
      // And the bridge's log names Claude's registration as revoked and contains none of Claude's tokens.
      await vi.waitFor(() => expect(bridgeLogSince(logOffset)).resolves.toMatch(revokedLine(claudeRecordId)), { timeout: AFTER_REVOKE_WAIT_MS });
      const log = await bridgeLogSince();
      for (const token of [claudeFirst.access_token, claudeFirst.refresh_token, claude.access_token, claude.refresh_token]) {
        expect(log).not.toContain(token);
      }
    },
    { fetch: bridge.fetch, confirm: alerts.confirm },
  );
});

test('revoking this Mac from its own menu signs it out at once, and "Sign In…" links it again as a new registration @TS005 @happyPath', { timeout: RELINK_TEST_TIMEOUT_MS }, async () => {
  // Given the bridge is running on the emulator suite behind its public address.
  await clearClientRecords();
  // And the owner's account exists and is enabled.
  const idToken = await ownerIdToken();
  // And Claude Code is connected.
  const claudeCodeId = await registerClient('Claude Code');
  const claudeCodeFirst = await signIn(claudeCodeId, idToken);
  const alerts = alertStandIn();

  await withLaunchedApp(
    async (launched, keychain) => {
      const { app, browser } = launched;
      // And the app is linked as the owner and holds an access token that has not expired.
      await linkOwner(launched);
      await waitForAppRows(app, [CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      const opensAfterSignIn = browser.opened.length;
      const revokedClientId = await registeredClientId(keychain);
      const revokedRecordId = listedId(app, THIS_MAC_NAME);
      const held = (await waitForNewTokens(keychain, await storedTokens(keychain))).tokens;

      // When the owner chooses "Revoke…" in the submenu of "iMessage Fire Bridge for Mac — this Mac".
      const revoking = chooseFromMenu(app, THIS_MAC_ROW, 'Revoke…');
      // Then a confirmation alert shows the message "Revoke this Mac?", its detail, and its buttons "Revoke", the
      // default, and "Cancel", the cancel button.
      await expectRevokeAlert(
        alerts,
        'Revoke this Mac?',
        'This Mac signs out of the bridge right away and stops receiving send requests. To link it again, choose Sign In… from this menu.',
      );

      // When the owner chooses "Revoke".
      const chosenAt = Date.now();
      alerts.choose('Revoke');
      await revoking;
      // Then as soon as the bridge confirms the revoke, and within one access-token lifetime, the menu shows "Signed
      // out" with the detail "The bridge ended this sign-in." and the action "Sign In…".
      expect(menuShown(app).lines).toEqual(['Signed out', 'The bridge ended this sign-in.']);
      expect(menuActionsShown(app)).toEqual(['Sign In…']);
      expect(Date.now() - chosenAt).toBeLessThan(ONE_LIFETIME_MS);
      // And the access token the app held, still unexpired, gets no sign-in token at the bridge's Firebase sign-in
      // exchange and no connected-apps list.
      expectNotSignedIn(await requestFirebaseToken(held.access_token));
      await expect(fetchConnectedApps({ bridge: bridgeTarget('emulator'), accessToken: held.access_token })).rejects.toThrow(
        '/connected-apps refused: HTTP 401',
      );
      expect(Number(jwtPayload(held.access_token)['exp']) * 1_000).toBeGreaterThan(Date.now());
      // And the menu has no Connected Apps section.
      expect(menuLinesShown(app).map(({ line }) => line)).not.toContain('Connected Apps');
      // And the app is no longer signed in to Firebase.
      // And the app holds no open send requests, and an open send request created now does not reach it within 2 seconds.
      await expectLinkClosed(app);
      // And the Keychain holds nothing for the app.
      expect(await readAppItem(keychain)).toBeUndefined();
      // And the refresh token the app held is refused with a sign-in failure saying the owner signed it out.
      await expectSignedOutRefresh(revokedClientId, held.refresh_token);
      // And Claude Code's next tool call confirms the caller is the owner.
      const claudeCode = await refreshTokens(claudeCodeId, claudeCodeFirst.refresh_token);
      expect(await callTool(claudeCode.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId: claudeCodeId });
      // And the browser has not been opened.
      expect(browser.opened).toHaveLength(opensAfterSignIn);

      // When the owner chooses "Sign In…" from the menu.
      const relinked = chooseFromMenu(app, 'Sign In…');
      // Then the menu shows "Signing in…".
      const consentUrl = await vi.waitFor(() => onlyPageOpenedAfter(browser, opensAfterSignIn), { timeout: UNFINISHED_SIGN_IN_TIMEOUT_MS });
      expect(menuShown(app).lines[0]).toBe('Signing in…');
      // And the app has registered itself with the bridge as a new registration.
      expect(await registeredClientId(keychain)).not.toBe(revokedClientId);
      // And the browser is opened once, on the bridge's consent page showing the app's name.
      expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
      const consentPage = await (await fetch(consentUrl)).text();
      expectConsentPageShowsAppName(consentPage);

      // When the owner signs in with their Google account and approves the app.
      await approveOnConsentPage(consentPage, idToken);
      await relinked;
      // Then the menu shows "Linked".
      expect(menuShown(app).lines[0]).toBe('Linked');
      // And the menu lists Claude Code, then exactly one "iMessage Fire Bridge for Mac — this Mac" row, which is the new
      // registration.
      await waitForAppRows(app, [CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      // And the app's revoked registration is not listed.
      expect(listedId(app, THIS_MAC_NAME)).not.toBe(revokedRecordId);
      expect(browser.opened).toHaveLength(opensAfterSignIn + 1);
    },
    { confirm: alerts.confirm },
  );
});

test.each(RETURNING_APPS)(
  '$name, which $kind, signs in again on the consent page after a revoke and works again, while its old sign-in stays dead @TS006 @happyPath',
  { timeout: RELINK_TEST_TIMEOUT_MS },
  async ({ name, identity }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    await clearClientRecords();
    // And the owner's account exists and is enabled.
    const idToken = await ownerIdToken();
    // And <name> is connected and holds an access token and a refresh token.
    const clientId = await identity();
    const beforeRevoke = await signIn(clientId, idToken);
    const row = `${name} — used in the last hour`;
    const alerts = alertStandIn();

    await withLaunchedApp(
      async (launched) => {
        const { app } = launched;
        // And the app is linked as the owner.
        await linkOwner(launched);
        await waitForAppRows(app, [row, THIS_MAC_ROW], LIST_WAIT_MS);
        // And the owner has revoked <name> from the menu.
        const revoking = chooseFromMenu(app, row, 'Revoke…');
        await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
        alerts.choose('Revoke');
        await revoking;
        await waitForAppRows(app, [THIS_MAC_ROW], AFTER_REVOKE_WAIT_MS);
        const registrations = await recordPaths();

        // When <name> starts sign-in again using its published identity URL or its existing registration.
        const signingIn = await startAuthorization(clientId);
        // Then the consent page shows the name "<name>" and the host it will return to.
        expectConsentPageShowsAppName(signingIn.html, name);
        expect(signingIn.html).toContain(`<code id="host">${new URL(REDIRECT_URI).host}</code>`);
        // And no new registration is created for <name>.
        expect(await recordPaths()).toEqual(registrations);

        // When the owner signs in with their Google account and approves <name>.
        const approval = await approveAuthorization(signingIn, idToken);
        // And <name> exchanges the sign-in code, with its PKCE verifier, for tokens.
        const signedInAgain = await exchangeForTokens(clientId, approval);
        // Then <name>'s tool call with its new access token confirms the caller is the owner.
        expect(await callTool(signedInAgain.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
        // And <name>'s refresh with its new refresh token gives it working tokens.
        const refreshed = await refreshTokens(clientId, signedInAgain.refresh_token);
        expect(await callTool(refreshed.access_token, 'whoami')).toMatchObject({ uid: EMULATOR_OWNER_UID, clientId });
        // And the refresh token <name> held before the revoke is still refused with a sign-in failure.
        await expectSignedOutRefresh(clientId, beforeRevoke.refresh_token);

        // When the app's next bridge-session refresh completes, and the owner opens the menu-bar menu.
        // Then the menu lists "<name> — used in the last hour".
        await waitForAppRows(app, [row, THIS_MAC_ROW], REFRESH_WAIT_MS);
        // And its submenu reads "Connected <today's date>", a separator, then "Revoke…".
        expect(appRowsShown(app)[0]?.submenu).toEqual(connectedTodaySubmenu());
      },
      { confirm: alerts.confirm, connectedAppsGapMs: SHORT_FETCH_GAP_MS },
    );
  },
);

/** The revoke's confirmation alert, shown once: this message and detail, with "Revoke" the default and "Cancel" the cancel button. */
async function expectRevokeAlert(alerts: AlertStandIn, message: string, detail: string): Promise<void> {
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  const [alert] = alerts.shown;
  expect(alert?.message).toBe(message);
  expect(alert?.detail).toBe(detail);
  expect(alert?.buttons).toEqual(['Revoke', 'Cancel']);
  expect(alert?.buttons[alert.defaultId]).toBe('Revoke');
  expect(alert?.buttons[alert.cancelId]).toBe('Cancel');
}

/** This refresh token is refused with a sign-in failure saying the owner signed the app out and it must sign in again. */
async function expectSignedOutRefresh(clientId: string, refreshToken: string): Promise<void> {
  const refused = await refresh(clientId, refreshToken);
  await expectInvalidGrant(refused.clone());
  expect(((await refused.json()) as { error_description?: string }).error_description).toBe(SIGNED_OUT_DESCRIPTION);
}

/** The document paths of every `oauthClients` record: a new registration adds one. */
async function recordPaths(): Promise<string[]> {
  return (await clientRecords()).map((record) => record.name);
}

/** An app row's submenu for an app connected today: "Connected <today's date>" (short month and day), a separator, "Revoke…". */
function connectedTodaySubmenu(): MenuLine[] {
  const today = new Intl.DateTimeFormat(MENU_DATES.locale, { timeZone: MENU_DATES.timeZone, month: 'short', day: 'numeric' }).format(Date.now());
  return [{ line: `Connected ${today}`, canBeChosen: false }, { line: '(separator)' }, { line: 'Revoke…', canBeChosen: true }];
}

/** The id the bridge listed this app under, from the list the menu shows. */
function listedId(app: BridgeApp, name: string): string {
  const view = app.connectedApps;
  const id = view?.kind === 'loaded' ? view.apps.find((listed) => listed.name === name)?.id : undefined;
  if (id === undefined) throw new Error(`the app's list has no "${name}"`);
  return id;
}

/** The bridge's log line for a revoke of this record, naming Claude's client_id. */
function revokedLine(recordId: string): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`revoked: client=${escape(CLAUDE_ID)} record=${recordId}`);
}
