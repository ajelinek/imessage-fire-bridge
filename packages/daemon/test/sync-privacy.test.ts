// F005 TSM005: a sync pass leaves no message text, handle, Contacts name, group name or Messages ID in the app's log
// or the bridge's, logging only counts, ROWID ranges and durations; and the cloud copy stays unreadable to the
// owner's own (owner-claim) session, since firestore.rules let it read only the outbox. The Mac is a fixture
// (sync-support's withMacFixture); the cloud copy is read as an administrator on the Firestore emulator.
import { randomInt, randomUUID } from 'node:crypto';
import { collection, doc, getDoc, getDocs } from 'firebase/firestore';
import { expect, test, vi } from 'vitest';
import { ownerClaimSession } from '../../function/test/support.js';
import {
  bridgeLogSince,
  bridgeLogSize,
  clearCloudCopy,
  cloudCopy,
  linkOwner,
  registeredClientId,
  storedTokens,
  syncedWithinBudget,
  withLaunchedApp,
  withMacFixture,
} from './support.js';
import { attributedBody } from './attributed-body-fixtures.js';

// How long the bridge's log may take to show the pass's line once its messages are in the cloud copy.
const BRIDGE_LOG_WAIT_MS = 5_000;
const DENIED = { code: 'permission-denied' };

/** A unique string the test generates and then searches the logs for. */
function sentinel(label: string): string {
  return `${label}${randomUUID().replaceAll('-', '')}`;
}

/**
 * The bridge's whole log since `offset`, read once it holds the scenario's trailing output: the sync push's own
 * request line after its "sync pushed:" line, and the /firebase-token exchange's token and request lines.
 */
async function scenarioBridgeLog(offset: number, clientId: string): Promise<string> {
  return vi.waitFor(
    async () => {
      const lines = (await bridgeLogSince(offset)).split('\n');
      const pushedAt = lines.findIndex((line) => line.includes('sync pushed:'));
      expect(lines.slice(pushedAt + 1)).toContainEqual(expect.stringContaining('http POST /trpc'));
      expect(lines).toContainEqual(expect.stringContaining(`firebase token issued: client=${clientId}`));
      expect(lines).toContainEqual(expect.stringContaining('http POST /firebase-token 200'));
      return lines.join('\n');
    },
    { timeout: BRIDGE_LOG_WAIT_MS, interval: 250 },
  );
}

test("syncing leaves no text, handle, name or Messages ID in either log, and the owner's own session still can't read the cloud copy @TS007 @happyPath", async () => {
  // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
  await clearCloudCopy();
  const first = sentinel('First');
  const last = sentinel('Last');
  const email = `${sentinel('mail')}@example.com`;
  const phone = `+1555${String(randomInt(10_000_000)).padStart(7, '0')}`;
  const groupName = sentinel('Group ');
  const plainText = sentinel('Plain text ');
  const bodyText = sentinel('Body text ');
  await withMacFixture(async (mac) => {
    // And the Contacts hold a card whose first and last names are sentinels, with a sentinel email address.
    mac.contacts.addCard({ first, last, emails: [email] });
    // And the Mac's Messages database holds an iMessage group chat whose name is a sentinel, with that email and a sentinel phone number.
    const chat = mac.messages.groupChat([email, phone], 'iMessage', groupName);

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched, keychain) => {
      await linkOwner(launched);
      const clientId = await registeredClientId(keychain);
      const logOffset = await bridgeLogSize();

      // When the test writes, in one transaction, a sentinel text from the email and then one stored only in the attributed body from the phone.
      const [fromEmail, fromPhone] = mac.messages.transaction(() => [
        mac.messages.write(chat, { from: email, text: plainText }),
        mac.messages.write(chat, { from: phone, text: null, attributedBody: attributedBody(bodyText) }),
      ]);

      // Then within 5 seconds the cloud copy holds both messages, with the sentinel texts and the sentinel names.
      await syncedWithinBudget('messages', fromPhone.guid, fromEmail.writtenAtMs);
      await syncedWithinBudget('messages', fromEmail.guid, fromEmail.writtenAtMs);
      const messages = await cloudCopy('messages');
      expect(messages.get(fromEmail.guid)).toMatchObject({ text: plainText, senderHandle: email, senderName: `${first} ${last}` });
      expect(messages.get(fromPhone.guid)).toMatchObject({ text: bodyText, senderHandle: phone, senderName: null });
      const stored = (await cloudCopy('chats')).get(chat.guid);
      expect(stored).toMatchObject({ displayName: groupName });
      expect(stored?.['participants']).toContainEqual({ handle: email, name: `${first} ${last}` });

      // And the app's log holds a line for the sync pass with its message count, ROWID range and duration.
      const passLine = new RegExp(`^message sync pushed rows ${fromEmail.rowid}-${fromPhone.rowid}: messages=2 chats=1 in \\d+ms$`);
      await vi.waitFor(() => expect(launched.logs).toContainEqual(expect.stringMatching(passLine)));

      // And the bridge's log holds a line reading "sync pushed: messages=2 chats=1 client=<the app's client id>".
      await vi.waitFor(
        async () => {
          const pushed = (await bridgeLogSince(logOffset)).split('\n').filter((line) => line.includes('sync pushed:'));
          expect(pushed).toEqual([expect.stringContaining(`sync pushed: messages=2 chats=1 client=${clientId}`)]);
          expect(pushed[0]).not.toMatch(new RegExp(`client=${clientId}[\\w-]`));
        },
        { timeout: BRIDGE_LOG_WAIT_MS, interval: 250 },
      );

      // And the owner-claim session is denied a read of either message and a read of the chat.
      const session = await ownerClaimSession((await storedTokens(keychain)).access_token);
      try {
        await expect(getDoc(doc(session.db, 'messages', fromEmail.guid))).rejects.toMatchObject(DENIED);
        await expect(getDoc(doc(session.db, 'messages', fromPhone.guid))).rejects.toMatchObject(DENIED);
        await expect(getDoc(doc(session.db, 'chats', chat.guid))).rejects.toMatchObject(DENIED);

        // And the owner-claim session is denied a query of the messages collection and of the chats collection.
        await expect(getDocs(collection(session.db, 'messages'))).rejects.toMatchObject(DENIED);
        await expect(getDocs(collection(session.db, 'chats'))).rejects.toMatchObject(DENIED);
      } finally {
        await session.close();
      }

      // And neither log contains any sentinel text, handle, name, group name, or either message's or the chat's Messages ID:
      // both are searched whole, once the bridge has written the scenario's last request's output.
      const secrets = [plainText, bodyText, email, phone, phone.slice(1), first, last, groupName, fromEmail.guid, fromPhone.guid, chat.guid];
      const bridgeLog = await scenarioBridgeLog(logOffset, clientId);
      const appLog = launched.logs.join('\n');
      expect(secrets.filter((secret) => appLog.includes(secret))).toEqual([]);
      expect(secrets.filter((secret) => bridgeLog.includes(secret))).toEqual([]);
    }, mac.appOptions);
  });
});
