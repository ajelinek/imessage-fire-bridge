// F007 TSM002 round 2, refused wipe calls: a wipe call the test sends straight to the bridge's public address (a tRPC
// sync.wipe call, as the app's tRPC client makes it, with no body) with Claude Code's access token for the MCP address,
// the access token of an app the owner revoked, or the app's test token at an API version one below the bridge's (as
// an F006 app sends) is refused as F005's refused push calls are (refusal-support's rows): it deletes nothing (every
// message and chat unchanged, field for field), the bridge logs no "sync wiped" line, and the linked app's own syncing
// carries on (TS015). The Mac holds "a small history of 50 texts" (small-history.ts), loaded before the scenario
// (history-support's historyLoaded), with Claude Code connected before the app links; the cloud copy is read as an
// administrator.
import { expect, test } from 'vitest';
import { jwtPayload, ownerIdToken } from '../../function/test/support.js';
import { historyLoaded } from './history-support.js';
import { CLAUDE_CODE_REFUSAL, otherAppBeforeLink, REVOKED_APP_REFUSAL, VERSION_BELOW_REFUSAL, type Refusal } from './refusal-support.js';
import { linkedWithSmallHistory } from './small-history.js';
import { bridgeLogLinesWithin, bridgeLogSize, CLAUDE_ID, cloudCopy, signIn, syncedWithinBudget } from './support.js';
import { appTestToken, sendSyncCall, WIPE_PROCEDURE } from './sync-call-record.js';

const SMALL_HISTORY_TEXTS = 50;
// Linking, the history load and the checks after, with room to spare.
const TEST_TIMEOUT_MS = 120_000;
// The bridge's line for a wipe call it carried out.
const SYNC_WIPED = 'sync wiped:';

const WIPE_REFUSALS: Refusal[] = [CLAUDE_CODE_REFUSAL, REVOKED_APP_REFUSAL, { ...VERSION_BELOW_REFUSAL, credential: `${VERSION_BELOW_REFUSAL.credential}, as an F006 app sends` }];

test.each(WIPE_REFUSALS)('a wipe call made with $credential is refused as $answer and deletes nothing, while the app keeps syncing @TS015 @errorPath', { timeout: TEST_TIMEOUT_MS }, ({ credentialFrom, expectAnswer }) =>
  // Given the bridge is running on the emulator suite behind its public address.
  // And the owner's account exists and is enabled (the suite's emulator owner).
  // And the Mac's Messages database holds a small history of 50 texts.
  // And the app is linked as the owner, and its history load has finished.
  linkedWithSmallHistory(
    { texts: SMALL_HISTORY_TEXTS },
    async (linked, { claudeCode, otherApp }) => {
      const { mac, jane, keychain } = linked;
      await historyLoaded(linked);
      // And the test records every field of every message and chat in the cloud copy.
      const recorded = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
      expect([recorded[0].size, [...recorded[1].keys()]]).toEqual([SMALL_HISTORY_TEXTS, [jane.guid]]);
      // And the test holds the app's test token for the bridge's public address.
      const app = await appTestToken(keychain);

      // When the test sends a wipe call with the row's credential.
      const credential = await credentialFrom({ app, claudeCode, otherApp });
      const logOffset = await bridgeLogSize();
      const response = await sendSyncCall(credential, '', WIPE_PROCEDURE);

      // Then the answer is the row's, given while the token it carried was still unexpired.
      await expectAnswer(response);
      if (credential.accessToken) expect(Number(jwtPayload(credential.accessToken)['exp']) * 1_000).toBeGreaterThan(Date.now());
      // And the cloud copy holds every message and chat as recorded, field for field.
      expect(await Promise.all([cloudCopy('messages'), cloudCopy('chats')])).toEqual(recorded);
      // And the bridge's log holds no "sync wiped" line (read once it holds the call's request line).
      await bridgeLogLinesWithin(logOffset, (lines) => {
        expect(lines).toContainEqual(expect.stringContaining(`http POST ${new URL(response.url).pathname} ${response.status} `));
        expect(lines.filter((line) => line.includes(SYNC_WIPED))).toEqual([]);
      });

      // And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds.
      const next = mac.messages.write(jane, { text: 'After the refused wipe call' });
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
    },
    // (Claude Code is connected, and holds an access token for the bridge's MCP address, and another app signed in for
    // the bridge's public address, before the app links: so the app is the Mac app.)
    async () => ({ claudeCode: (await signIn(CLAUDE_ID, await ownerIdToken())).access_token, otherApp: await otherAppBeforeLink() }),
  ),
);
