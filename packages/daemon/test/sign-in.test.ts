// F003 TSM001: on first launch with nothing in the Keychain, the app shows "Signed out" and opens no browser; "Sign
// In…" registers it with the bridge, opens the browser once on the consent page, and links the Mac once the owner
// signs in there (or on the same page reopened from the menu); a sign-in never finished times out to "Signed out",
// and "Sign In…" starts it again.
// "Launching the app" starts its core in-process on a dedicated test keychain, with a test browser opener
// standing in for the browser: the test loads the consent page, signs the owner in, and follows the redirect
// back to the app.
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test, vi } from 'vitest';
import { clientRecords, EMULATOR_OWNER_UID, ownerIdToken, PUBLIC_BASE_URL } from '../../function/test/support.js';
import {
  approveOnConsentPage,
  chooseFromMenu,
  expectConsentPageShowsAppName,
  filesContaining,
  menuShown,
  onlyPageOpenedAfter,
  OUTAGE_RETRY_MS,
  readAppItem,
  registeredClientId,
  SERVER_ERROR_STATUS,
  storedTokens,
  switchableBridge,
  UNFINISHED_SIGN_IN_TIMEOUT_MS,
  waitForMenuLines,
  withLaunchedApp,
  type LaunchedApp,
} from './support.js';

// Long enough for "Sign In…" to read the Keychain, rediscover the bridge and open the browser.
const REOPEN_WAIT_MS = 5_000;
// How the app's return address answers a return that does not carry its sign-in's state.
const FORGED_RETURN_STATUS = 400;
const AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

test('on first launch the app shows "Signed out", and the owner signs in once in the browser from "Sign In…" and the app becomes linked @TS001 @happyPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, the same API version, an empty Keychain.
  const idToken = await ownerIdToken();
  await withLaunchedApp(async ({ app, browser, logs, commands }, keychain) => {
    expect(await readAppItem(keychain)).toBeUndefined();

    // When the owner launches the app.
    await app.launch();

    // Then the menu shows "Signed out" with its "Sign In…" action, no browser has been opened, and the app has not
    // registered itself with the bridge.
    expect(menuShown(app)).toEqual({ lines: ['Signed out', 'Sign in to link this Mac to the bridge.'], tooltip: 'iMessage Fire Bridge: Signed out' });
    expect(browser.opened).toEqual([]);
    expect(await readAppItem(keychain)).toBeUndefined();

    // When the owner chooses "Sign In…" from the menu.
    const launched = chooseFromMenu(app, 'Sign In…');
    const consentUrl = await browser.firstOpen;

    // Then the menu says to finish in the browser, the registration is in the Keychain, and the browser
    // was opened once, on the consent page showing the app's name and a return address on this Mac.
    expect(menuShown(app).lines).toEqual(['Signing in…', 'Finish in your browser.']);
    const registered = await readAppItem(keychain);
    expect(registered).toMatchObject({ clientInformation: { client_id: expect.any(String) as unknown } });
    expect(registered).not.toHaveProperty('tokens');
    expect(browser.opened).toEqual([consentUrl]);
    expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
    const returnAddress = new URL(consentUrl.searchParams.get('redirect_uri') ?? '');
    expect(returnAddress.hostname).toBe('127.0.0.1');
    const html = await (await fetch(consentUrl)).text();
    expectConsentPageShowsAppName(html);
    expect(html).toContain(`<code id="host">${returnAddress.origin}</code>`);

    // When the owner signs in with Google and approves, and the browser follows the redirect back.
    await approveOnConsentPage(html, idToken);
    await launched;
    // The browser was opened only that once, through the code exchange and the link.
    expect(browser.opened).toEqual([consentUrl]);

    // Then both tokens are in the Keychain and the return address is closed.
    const tokens = await storedTokens(keychain);
    expect(tokens).toMatchObject({ access_token: expect.any(String) as unknown, refresh_token: expect.any(String) as unknown });
    await expect(fetch(returnAddress)).rejects.toThrow();

    // And the app is signed in to Firebase as the owner, carrying the owner claim.
    const user = app.firebaseUser;
    expect(user?.uid).toBe(EMULATOR_OWNER_UID);
    expect((await user?.getIdTokenResult())?.claims['owner']).toBe(true);

    // And the menu shows the link to the emulator's Hosting host.
    expect(menuShown(app)).toEqual({ lines: ['Linked', `Bridge: ${PUBLIC_BASE_URL.host}`], tooltip: 'iMessage Fire Bridge: Linked' });

    // And the registration and tokens are in no file, no log line and no process argv.
    const secrets = [await registeredClientId(keychain), tokens.access_token, tokens.refresh_token];
    const encodedSecrets = [...secrets, ...secrets.map((secret) => Buffer.from(secret).toString('hex'))];
    expect(await filesContaining(keychain.dir, secrets)).toEqual([]);
    expect(logs.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((argv) => encodedSecrets.some((secret) => argv.join(' ').includes(secret)))).toEqual([]);
  });
});

test('the owner reopens the sign-in page from the menu and finishes signing in there @TS002 @happyPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, an empty Keychain, and the app launched and
  // signing in, its first sign-in page never loaded (the tab was closed).
  const idToken = await ownerIdToken();
  await withLaunchedApp(async ({ app, browser }, keychain) => {
    const launched = app.start();
    const consentUrl = await browser.firstOpen;
    expect(menuShown(app).lines[0]).toBe('Signing in…');
    const registration = await readAppItem(keychain);
    const registrationCount = (await clientRecords()).length;

    // When the owner chooses "Open Sign-In Page Again…" from the menu.
    await chooseFromMenu(app, 'Open Sign-In Page Again…');

    // Then the browser is opened once more, on the same consent page as before.
    expect(browser.opened.map((url) => url.href)).toEqual([consentUrl.href, consentUrl.href]);
    // And the app has not registered itself with the bridge a second time.
    expect(await readAppItem(keychain)).toEqual(registration);
    expect(await clientRecords()).toHaveLength(registrationCount);

    // When the owner signs in with Google and approves the app on the reopened page.
    await approveOnConsentPage(await (await fetch(consentUrl)).text(), idToken);
    await launched;

    // Then the menu shows "Linked".
    expect(menuShown(app).lines[0]).toBe('Linked');
  });
});

test('a browser sign-in the owner never finishes returns the app to "Signed out", and "Sign In…" starts it again and links @TS011 @errorPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, an empty Keychain, and the app launched and
  // signing in, with its sign-in flow timeout shortened.
  const idToken = await ownerIdToken();
  await withLaunchedApp(
    async ({ app, browser }, keychain) => {
      const launched = app.start();
      const firstConsentUrl = await browser.firstOpen;
      expect(menuShown(app).lines[0]).toBe('Signing in…');

      // When the owner leaves the browser without signing in until the sign-in flow times out.
      await expect(launched).rejects.toThrow('the browser sign-in timed out');

      // Then the menu shows "Signed out" with its detail; its "Sign In…" action is the one chosen below.
      expect(menuShown(app)).toEqual({ lines: ['Signed out', 'Sign in to link this Mac to the bridge.'], tooltip: 'iMessage Fire Bridge: Signed out' });
      // And the app's return address on this Mac no longer accepts connections.
      await expect(fetch(new URL(firstConsentUrl.searchParams.get('redirect_uri') ?? ''))).rejects.toThrow();
      // And the Keychain holds no tokens for the app: only the registration it made on launch.
      const registration = await readAppItem(keychain);
      expect(Object.keys(registration ?? {})).toEqual(['clientInformation']);
      const registrationCount = (await clientRecords()).length;

      // When the owner chooses "Sign In…" from the menu.
      const relinked = chooseFromMenu(app, 'Sign In…');

      // Then the menu shows "Signing in…", and the browser is opened once more, on the bridge's consent page.
      const consentUrl = await secondOpen(browser);
      expect(menuShown(app).lines[0]).toBe('Signing in…');
      expect(browser.opened).toHaveLength(2);
      expect(`${consentUrl.origin}${consentUrl.pathname}`).toBe(new URL('/authorize', PUBLIC_BASE_URL).href);
      // And the app has not registered itself with the bridge a second time.
      expect(await readAppItem(keychain)).toEqual(registration);
      expect(await clientRecords()).toHaveLength(registrationCount);

      // When the owner signs in with their Google account and approves the app.
      await approveOnConsentPage(await (await fetch(consentUrl)).text(), idToken);
      await relinked;

      // Then the menu shows "Linked".
      expect(menuShown(app).lines[0]).toBe('Linked');
    },
    { signInTimeoutMs: UNFINISHED_SIGN_IN_TIMEOUT_MS },
  );
});

test('a first sign-in the owner finishes whose link then gets a server error retries as an outage and links on its own, without the browser @TS001 @errorPath', async () => {
  // Given: the bridge on the emulator suite behind its public address, whose /firebase-token answers with a server
  // error, the owner's account, and an empty Keychain.
  const idToken = await ownerIdToken();
  const bridge = await switchableBridge();
  bridge.failWith(SERVER_ERROR_STATUS, '/firebase-token');
  await withLaunchedApp(
    async ({ app, browser }, keychain) => {
      // When the owner launches the app, and signs in with Google and approves it on the consent page.
      const launched = app.start();
      await approveOnConsentPage(await (await fetch(await browser.firstOpen)).text(), idToken);
      await launched;

      // Then the menu names the outage rather than "Signing in…", with both tokens in the Keychain, and the browser was opened once.
      expect(menuShown(app).lines).toEqual(['Needs attention: bridge unreachable', 'Retrying on its own.']);
      expect(await storedTokens(keychain)).toMatchObject({ access_token: expect.any(String) as unknown });
      expect(browser.opened).toHaveLength(1);

      // When the bridge answers again; then the app links on its own, without opening the browser again.
      bridge.answerAgain();
      await waitForMenuLines(app, ['Linked', `Bridge: ${PUBLIC_BASE_URL.host}`]);
      expect(browser.opened).toHaveLength(1);
    },
    { fetch: bridge.fetch, retryDelayMs: OUTAGE_RETRY_MS },
  );
});

test('a return to the app that does not carry back its sign-in state leaves the sign-in waiting, and the owner then links @TS001 @errorPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, an empty Keychain, and the app launched and signing in.
  const idToken = await ownerIdToken();
  await withLaunchedApp(async ({ app, browser }) => {
    const launched = app.start();
    const consentUrl = await browser.firstOpen;
    expect(consentUrl.searchParams.get('state')).toEqual(expect.any(String));
    const returnAddress = consentUrl.searchParams.get('redirect_uri') ?? '';

    // When another page sends the browser to the app's return address without this sign-in's state, or with another.
    const forged: Record<string, string>[] = [{ error: 'access_denied' }, { error: 'access_denied', state: 'not-this-sign-in' }, { code: 'forged', state: 'not-this-sign-in' }];
    for (const params of forged) {
      // Then the return address turns it away, and the app is still signing in.
      expect((await fetch(withParams(returnAddress, params))).status).toBe(FORGED_RETURN_STATUS);
      expect(menuShown(app).lines[0]).toBe('Signing in…');
    }

    // When the owner signs in with Google and approves the app; then the menu shows "Linked".
    await approveOnConsentPage(await (await fetch(consentUrl)).text(), idToken);
    await launched;
    expect(menuShown(app).lines[0]).toBe('Linked');
  });
});

test('a sign-in page the bridge names on another origin is refused without opening the browser @TS001 @errorPath', async () => {
  // Given: the bridge on the emulator suite, whose metadata names a sign-in page on another origin, and an empty Keychain.
  await withLaunchedApp(
    async ({ app, browser }) => {
      // When the owner launches the app; then the sign-in fails, and the browser was never opened.
      await expect(app.start()).rejects.toThrow('refused to open a sign-in page outside the bridge');
      expect(browser.opened).toEqual([]);
    },
    { fetch: bridgeNamingSignInPage('https://elsewhere.example/authorize'), signInTimeoutMs: UNFINISHED_SIGN_IN_TIMEOUT_MS },
  );
});

/** The bridge's fetch, with its authorization-server metadata naming this sign-in page instead of its own. */
function bridgeNamingSignInPage(authorizationEndpoint: string): FetchLike {
  return async (url, init) => {
    const response = await fetch(url, init);
    if (!new URL(url).pathname.startsWith(AUTHORIZATION_SERVER_METADATA_PATH) || !response.ok) return response;
    return Response.json({ ...((await response.json()) as object), authorization_endpoint: authorizationEndpoint });
  };
}

function withParams(address: string, params: Record<string, string>): URL {
  const url = new URL(address);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url;
}

/** The second page the app asked the browser to open, once it has. */
function secondOpen(browser: LaunchedApp['browser']): Promise<URL> {
  return vi.waitFor(() => onlyPageOpenedAfter(browser, 1), { timeout: REOPEN_WAIT_MS });
}
