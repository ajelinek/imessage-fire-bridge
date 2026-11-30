// F003 TSM001: on first launch with nothing in the Keychain, the app registers itself with the bridge, opens
// the browser once on the consent page, and links the Mac once the owner signs in there (or on the same page
// reopened from the menu). "Launching the app"
// starts its core in-process on a dedicated test keychain, with a test browser opener standing in for the
// browser: the test loads the consent page, signs the owner in, and follows the redirect back to the app.
import { expect, test } from 'vitest';
import { clientRecords, EMULATOR_OWNER_UID, ownerIdToken, PUBLIC_BASE_URL } from '../../function/test/support.js';
import {
  approveOnConsentPage,
  chooseFromMenu,
  createTestKeychain,
  deleteTestKeychain,
  filesContaining,
  launchApp,
  menuShown,
  readAppItem,
} from './support.js';

const APP_NAME = 'iMessage Fire Bridge for Mac';

test('on first launch the owner signs in once in the browser and the app becomes linked @TS001 @happyPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, the same API version, an empty Keychain.
  const idToken = await ownerIdToken();
  const keychain = await createTestKeychain();
  const { app, browser, logs, commands } = launchApp(keychain);
  expect(await readAppItem(keychain)).toBeUndefined();

  try {
    // When the owner launches the app.
    const launched = app.start();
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
    expect(html).toContain(`<span class="client" id="client">${APP_NAME}</span>`);
    expect(html).toContain(`<code id="host">${returnAddress.host}</code>`);

    // When the owner signs in with Google and approves, and the browser follows the redirect back.
    await approveOnConsentPage(html, idToken);
    await launched;
    // The browser was opened only that once, through the code exchange and the link.
    expect(browser.opened).toEqual([consentUrl]);

    // Then both tokens are in the Keychain and the return address is closed.
    const stored = (await readAppItem(keychain)) as { clientInformation: { client_id: string }; tokens: { access_token: string; refresh_token: string } };
    expect(stored.tokens).toMatchObject({ access_token: expect.any(String) as unknown, refresh_token: expect.any(String) as unknown });
    await expect(fetch(returnAddress)).rejects.toThrow();

    // And the app is signed in to Firebase as the owner, carrying the owner claim.
    const user = app.firebaseUser;
    expect(user?.uid).toBe(EMULATOR_OWNER_UID);
    expect((await user?.getIdTokenResult())?.claims['owner']).toBe(true);

    // And the menu shows the link to the emulator's Hosting host.
    expect(menuShown(app)).toEqual({ lines: ['Linked', `Bridge: ${PUBLIC_BASE_URL.host}`], tooltip: 'iMessage Fire Bridge: Linked' });

    // And the registration and tokens are in no file, no log line and no process argv.
    const secrets = [stored.clientInformation.client_id, stored.tokens.access_token, stored.tokens.refresh_token];
    const encodedSecrets = [...secrets, ...secrets.map((secret) => Buffer.from(secret).toString('hex'))];
    expect(await filesContaining(keychain.dir, secrets)).toEqual([]);
    expect(logs.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter((argv) => encodedSecrets.some((secret) => argv.join(' ').includes(secret)))).toEqual([]);
  } finally {
    await app.stop();
    await deleteTestKeychain(keychain);
  }
});

test('the owner reopens the sign-in page from the menu and finishes signing in there @TS002 @happyPath', async () => {
  // Given: the bridge on the emulator suite, the owner's account, an empty Keychain, and the app launched and
  // signing in, its first sign-in page never loaded (the tab was closed).
  const idToken = await ownerIdToken();
  const keychain = await createTestKeychain();
  const { app, browser } = launchApp(keychain);

  try {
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
    const reopened = browser.opened[1] ?? consentUrl;
    await approveOnConsentPage(await (await fetch(reopened)).text(), idToken);
    await launched;

    // Then the menu shows "Linked".
    expect(menuShown(app).lines[0]).toBe('Linked');
  } finally {
    await app.stop();
    await deleteTestKeychain(keychain);
  }
});
