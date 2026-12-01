// F003 TSM008: the app and the bridge must share one API version (D04). A start from the Keychain on an app whose API
// version differs from the bridge's opens no live link: the menu says which side to update and names both API
// versions, the app is not signed in to Firebase, the browser stays closed, and the Keychain keeps the app's
// registration and tokens.
import { expect, test } from 'vitest';
import { API_VERSION } from '../../function/src/api-contract.js';
import { expectLinkClosed, linkOwner, menuIconShown, menuShown, readAppItem, withLaunchedApp, withRestartedApp } from './support.js';

/** One row of @TS020's examples: the app's API version relative to the bridge's, and the side the menu says to update. */
type VersionGap = { relation: string; fix: string; appVersion: number };

// The bridge on the emulator suite runs its own API version, API_VERSION; the app is set one away from it.
const VERSION_GAPS: VersionGap[] = [
  { relation: 'one below', fix: 'update the app', appVersion: API_VERSION - 1 },
  { relation: 'one above', fix: 'redeploy the bridge', appVersion: API_VERSION + 1 },
];

test.each(VERSION_GAPS)(
  "an app on an API version $relation the bridge's opens no listener and the menu says to $fix @TS020 @errorPath",
  async ({ fix, appVersion }) => {
    // Given: the bridge on the emulator suite behind its public address, and the owner signed in once and the app not running.
    await withLaunchedApp(async (first, keychain) => {
      await linkOwner(first);
      await first.app.stop();
      const registration = (await readAppItem(keychain))?.['clientInformation'];
      expect(registration).toMatchObject({ client_id: expect.any(String) as unknown });

      // And the app is on an API version <relation> the bridge's. When the app is started.
      await withRestartedApp(
        keychain,
        async (restarted) => {
          await restarted.app.start();

          // Then the menu-bar item appears and its menu shows "Needs attention: <fix>" (with the attention icon).
          // And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's.
          expect(menuShown(restarted.app).lines).toEqual([`Needs attention: ${fix}`, `App API v${appVersion}, bridge API v${API_VERSION}.`]);
          expect(menuIconShown(restarted.app)).toBe('attention');
          // And the app is not signed in to Firebase. And an open send request created now does not reach the app within 2 seconds.
          await expectLinkClosed(restarted.app);
          // And the browser has not been opened.
          expect(restarted.browser.opened).toEqual([]);
          // And the Keychain still holds the app's registration and tokens.
          expect(await readAppItem(keychain)).toMatchObject({
            clientInformation: registration,
            tokens: { access_token: expect.any(String) as unknown, refresh_token: expect.any(String) as unknown },
          });
        },
        { apiVersion: appVersion },
      );
    });
  },
);
