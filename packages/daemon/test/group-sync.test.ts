// F005 TSM002: a group chat's messages and participants carry each person's Contacts name, and the rows Messages
// writes for its tapbacks, photo changes, member changes and renames add no messages. The Mac is a fixture
// (sync-support's withMacFixture): a chat.db and an AddressBook source database in temp folders, written by the test as
// Messages and Contacts would. The cloud copy is read as an administrator on the Firestore emulator.
import { expect, test } from 'vitest';
import { clearCloudCopy, cloudCopy, linkOwner, syncedWithinBudget, withLaunchedApp, withMacFixture } from './support.js';

const JANE = '+15551234567';
const BOB = 'bob@example.com';
const ACME = '+15559876543';
const NO_CARD = '+15550001111';
const JOINER = '+15550002222';

test('a group chat lists each person by their Contacts name, and its renames, photo changes and tapbacks add no messages @TS004 @happyPath', async () => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold a person card for Jane, an email card for Bob, and an organization-only card for Acme Dental.
    mac.contacts.addCard({ first: 'Jane', last: 'Doe', phones: ['(555) 123-4567'] });
    mac.contacts.addCard({ first: 'Bob', last: 'Smith', emails: ['Bob@Example.com'] });
    mac.contacts.addCard({ organization: 'Acme Dental', phones: ['+1 555-987-6543'] });
    // And the Mac's Messages database holds an iMessage group chat named "Hiking Crew" with these 4 handles.
    const chat = mac.messages.groupChat([JANE, BOB, ACME, NO_CARD], 'iMessage', 'Hiking Crew');

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When, in "Hiking Crew", these happen in order.
      const trailhead = mac.messages.write(chat, { from: BOB, text: 'Trailhead at 8?' });
      const events = [
        mac.messages.tapback(chat, JANE, trailhead, 'Trailhead at 8?'),
        mac.messages.changePhoto(chat, JANE),
        mac.messages.addMember(chat, BOB, JOINER),
        mac.messages.leave(chat, JOINER),
        mac.messages.rename(chat, BOB, 'Trail Crew'),
      ];
      const snacks = mac.messages.write(chat, { from: NO_CARD, text: "I'll bring snacks" });
      const seeYou = mac.messages.write(chat, { from: JANE, text: 'See you there' });

      // Then within 5 seconds of Jane's text the cloud copy holds exactly 3 messages for that chat, all with isOtp false.
      await syncedWithinBudget('messages', seeYou.guid, seeYou.writtenAtMs);
      const messages = await cloudCopy('messages');
      const inChat = [...messages].filter(([, message]) => message['chatGuid'] === chat.guid);
      expect(inChat.map(([guid]) => guid).sort()).toEqual([trailhead.guid, snacks.guid, seeYou.guid].sort());
      expect(messages.get(trailhead.guid)).toMatchObject({ text: 'Trailhead at 8?', senderHandle: BOB, senderName: 'Bob Smith', isOtp: false });
      expect(messages.get(snacks.guid)).toMatchObject({ text: "I'll bring snacks", senderHandle: NO_CARD, senderName: null, isOtp: false });
      expect(messages.get(seeYou.guid)).toMatchObject({ text: 'See you there', senderHandle: JANE, senderName: 'Jane Doe', isOtp: false });

      // And no message in the cloud copy is the tapback, the photo change, the member joining, the member leaving or the rename.
      expect(events.filter(({ guid }) => messages.has(guid))).toEqual([]);

      // And the chat has isGroup true, displayName "Trail Crew" and lastMessageAt equal to Jane's text's sentAt.
      const stored = (await cloudCopy('chats')).get(chat.guid);
      expect(stored).toMatchObject({ isGroup: true, displayName: 'Trail Crew', lastMessageAt: new Date(seeYou.sentAtMs) });

      // And its participants, in any order, are the 4 handles with their Contacts names (null with no card).
      const byHandle = (a: { handle: string }, b: { handle: string }): number => a.handle.localeCompare(b.handle);
      const participants = [
        { handle: JANE, name: 'Jane Doe' },
        { handle: BOB, name: 'Bob Smith' },
        { handle: ACME, name: 'Acme Dental' },
        { handle: NO_CARD, name: null },
      ];
      expect([...(stored?.['participants'] as { handle: string }[])].sort(byHandle)).toEqual(participants.sort(byHandle));

      // And its participantHandles hold exactly those 4 handles.
      expect([...(stored?.['participantHandles'] as string[])].sort()).toEqual([JANE, BOB, ACME, NO_CARD].sort());
    }, mac.appOptions);
  });
});

test('an email handle Messages files in mixed case is stored lowercased, and still finds its Contacts name @TS004', async () => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold an email card for Bob, and the Mac's Messages database files his handle in mixed case.
    mac.contacts.addCard({ first: 'Bob', last: 'Smith', emails: [BOB] });
    const chat = mac.messages.groupChat([JANE, 'Bob@Example.com'], 'iMessage', 'Hiking Crew');

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When Bob writes in the group.
      const sent = mac.messages.write(chat, { from: 'Bob@Example.com', text: 'Trailhead at 8?' });

      // Then his message and the chat carry his handle lowercased, with his Contacts name.
      await syncedWithinBudget('messages', sent.guid, sent.writtenAtMs);
      expect((await cloudCopy('messages')).get(sent.guid)).toMatchObject({ senderHandle: BOB, senderName: 'Bob Smith' });
      const stored = (await cloudCopy('chats')).get(chat.guid);
      expect(stored?.['participants']).toContainEqual({ handle: BOB, name: 'Bob Smith' });
      expect([...(stored?.['participantHandles'] as string[])].sort()).toEqual([JANE, BOB].sort());
    }, mac.appOptions);
  });
});
