// F005 TSM003: a message from a short-code or alphanumeric sender, or one whose text has a one-time code and a
// keyword (sent or received), syncs whole with isOtp true; other messages sync with isOtp false. The Mac is a fixture
// (sync-support's withMacFixture): a chat.db in a temp folder, written by the test as Messages would. The cloud copy is
// read as an administrator on the Firestore emulator.
import { expect, test } from 'vitest';
import { clearCloudCopy, linkOwner, syncedWithinBudget, withLaunchedApp, withMacFixture } from './support.js';

const JANE = '+15551234567';

// @TS005's Examples: who sends the text (the other person in a one-to-one chat with them, or the owner to them), the
// text, the service, and whether it is flagged as a one-time code.
const ONE_TIME_CODES: { sender: string; handle: string; fromMe: boolean; text: string; service: string; flagged: boolean }[] = [
  { sender: 'the short code 32665', handle: '32665', fromMe: false, text: 'Reply YES to confirm your appointment', service: 'SMS', flagged: true },
  { sender: 'the alphanumeric sender GOOGLE', handle: 'GOOGLE', fromMe: false, text: 'Your account settings were updated', service: 'SMS', flagged: true },
  { sender: JANE, handle: JANE, fromMe: false, text: 'Your verification code is 482913', service: 'SMS', flagged: true },
  { sender: JANE, handle: JANE, fromMe: false, text: 'G-482913 is your sign-in code', service: 'SMS', flagged: true },
  { sender: JANE, handle: JANE, fromMe: false, text: 'Login PIN: 482 913', service: 'iMessage', flagged: true },
  { sender: `the owner (to ${JANE})`, handle: JANE, fromMe: true, text: 'My 2FA passcode is 4821', service: 'iMessage', flagged: true },
  { sender: JANE, handle: JANE, fromMe: false, text: 'See you at 1230 on Friday', service: 'iMessage', flagged: false },
  { sender: JANE, handle: JANE, fromMe: false, text: 'The code word is pineapple', service: 'iMessage', flagged: false },
];

test.each(ONE_TIME_CODES)('a text from $sender reading "$text" syncs whole with isOtp $flagged @TS005 @happyPath', async ({ handle, fromMe, text, service, flagged }) => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Mac's Messages database holds a one-to-one chat with the sender (or, for the owner, the person texted).
    const chat = mac.messages.oneToOneChat(handle, service);
    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When the sender sends the text over the service.
      const written = mac.messages.write(chat, { text, fromMe });

      // Then within 5 seconds the cloud copy holds that message with its text whole and isOtp as flagged.
      const { document } = await syncedWithinBudget('messages', written.guid, written.writtenAtMs);
      expect(document).toMatchObject({ text, isOtp: flagged });
    }, mac.appOptions);
  });
});
