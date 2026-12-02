// F005 TSM002: a group chat's messages and participants carry each person's Contacts name, and the rows Messages
// writes for its tapbacks, photo changes, member changes and renames add no messages. The Mac is a fixture
// (sync-support's withMacFixture): a chat.db and an AddressBook source database in temp folders, written by the test as
// Messages and Contacts would. The cloud copy is read as an administrator on the Firestore emulator.
import { expect, test } from 'vitest';
import { clearCloudCopy, cloudCopy, GROUP_MEMBER, JANE, linkOwner, menuShown, syncedWithinBudget, withLaunchedApp, withMacFixture } from './support.js';

const BOB = 'bob@example.com';
const ACME = '+15559876543';
const JOINER = '+15550002222';
const NEW_NUMBER = '+15559990000';
const byHandle = (a: { handle: string }, b: { handle: string }): number => a.handle.localeCompare(b.handle);

test('a group chat lists each person by their Contacts name, and its renames, photo changes and tapbacks add no messages @TS004 @happyPath', async () => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold a person card for Jane, an email card for Bob, and an organization-only card for Acme
    // Dental.
    mac.contacts.addCard({ first: 'Jane', last: 'Doe', phones: ['(555) 123-4567'] });
    mac.contacts.addCard({ first: 'Bob', last: 'Smith', emails: ['Bob@Example.com'] });
    mac.contacts.addCard({ organization: 'Acme Dental', phones: ['+1 555-987-6543'] });
    // And the Mac's Messages database holds an iMessage group chat named "Hiking Crew" with these 4 handles.
    const chat = mac.messages.groupChat([JANE, BOB, ACME, GROUP_MEMBER], 'iMessage', 'Hiking Crew');

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When, in "Hiking Crew", these happen in order.
      const trailhead = mac.messages.write(chat, { from: BOB, text: 'Trailhead at 8?' });
      const events = [
        mac.messages.tapback(chat, JANE, trailhead, { quoting: 'Trailhead at 8?' }),
        mac.messages.changePhoto(chat, JANE),
        mac.messages.addMember(chat, BOB, JOINER),
        mac.messages.leave(chat, JOINER),
        mac.messages.rename(chat, BOB, 'Trail Crew'),
      ];
      const snacks = mac.messages.write(chat, { from: GROUP_MEMBER, text: "I'll bring snacks" });
      const seeYou = mac.messages.write(chat, { from: JANE, text: 'See you there' });

      // Then within 5 seconds of Jane's text the cloud copy holds exactly 3 messages for that chat, all with isOtp
      // false.
      await syncedWithinBudget('messages', seeYou.guid, seeYou.writtenAtMs);
      const messages = await cloudCopy('messages');
      const inChat = [...messages].filter(([, message]) => message['chatGuid'] === chat.guid);
      expect(inChat.map(([guid]) => guid).sort()).toEqual([trailhead.guid, snacks.guid, seeYou.guid].sort());
      expect(messages.get(trailhead.guid)).toMatchObject({ text: 'Trailhead at 8?', senderHandle: BOB, senderName: 'Bob Smith', isOtp: false });
      expect(messages.get(snacks.guid)).toMatchObject({ text: "I'll bring snacks", senderHandle: GROUP_MEMBER, senderName: null, isOtp: false });
      expect(messages.get(seeYou.guid)).toMatchObject({ text: 'See you there', senderHandle: JANE, senderName: 'Jane Doe', isOtp: false });

      // And no message in the cloud copy is the tapback, the photo change, the member joining, the member leaving or
      // the rename.
      expect(events.filter(({ guid }) => messages.has(guid))).toEqual([]);

      // And the chat has isGroup true, displayName "Trail Crew" and lastMessageAt equal to Jane's text's sentAt.
      const stored = (await cloudCopy('chats')).get(chat.guid);
      expect(stored).toMatchObject({ isGroup: true, displayName: 'Trail Crew', lastMessageAt: new Date(seeYou.sentAtMs) });

      // And its participants, in any order, are the 4 handles with their Contacts names (null with no card).
      const participants = [
        { handle: JANE, name: 'Jane Doe' },
        { handle: BOB, name: 'Bob Smith' },
        { handle: ACME, name: 'Acme Dental' },
        { handle: GROUP_MEMBER, name: null },
      ];
      expect([...(stored?.['participants'] as { handle: string }[])].sort(byHandle)).toEqual(participants.sort(byHandle));

      // And its participantHandles hold exactly those 4 handles.
      expect([...(stored?.['participantHandles'] as string[])].sort()).toEqual([JANE, BOB, ACME, GROUP_MEMBER].sort());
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

test("after a Contacts change, each chat's names update with its next message, while earlier messages keep theirs @TS010 @edgePath", async () => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold a card for Jane with her phone number and a card for Bob with his email.
    const janeCard = mac.contacts.addCard({ first: 'Jane', last: 'Doe', phones: ['(555) 123-4567'] });
    const bobCard = mac.contacts.addCard({ first: 'Bob', last: 'Smith', emails: [BOB] });
    // And the Mac's Messages database holds a one-to-one chat with Jane and the group "Hiking Crew" with Jane and Bob.
    const direct = mac.messages.oneToOneChat(JANE, 'iMessage');
    const group = mac.messages.groupChat([JANE, BOB], 'iMessage', 'Hiking Crew');

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // And Jane texted "Trailhead at 8?" in "Hiking Crew" and "Hi" in the one-to-one chat, both stored as "Jane Doe".
      const trailhead = mac.messages.write(group, { from: JANE, text: 'Trailhead at 8?' });
      const hi = mac.messages.write(direct, { text: 'Hi' });
      const { document: trailheadBefore } = await syncedWithinBudget('messages', trailhead.guid, trailhead.writtenAtMs);
      await syncedWithinBudget('messages', hi.guid, hi.writtenAtMs);
      expect(trailheadBefore).toMatchObject({ senderName: 'Jane Doe' });
      expect((await cloudCopy('messages')).get(hi.guid)).toMatchObject({ senderName: 'Jane Doe' });

      // When Jane's card is renamed "Jane Smith" and Bob's card is deleted, and Bob texts "Running late" in "Hiking
      // Crew".
      mac.contacts.renameCard(janeCard, { first: 'Jane', last: 'Smith' });
      mac.contacts.deleteCard(bobCard);
      const late = mac.messages.write(group, { from: BOB, text: 'Running late' });

      // Then within 5 seconds the cloud copy holds "Running late" from Bob's handle with no name.
      const { document: lateStored } = await syncedWithinBudget('messages', late.guid, late.writtenAtMs);
      expect(lateStored).toMatchObject({ text: 'Running late', senderHandle: BOB, senderName: null });
      // And "Hiking Crew" lists Jane as "Jane Smith" and Bob with no name, and keeps its displayName.
      const chats = await cloudCopy('chats');
      const groupParticipants = [...(chats.get(group.guid)?.['participants'] as { handle: string }[])].sort(byHandle);
      expect(groupParticipants).toEqual([{ handle: JANE, name: 'Jane Smith' }, { handle: BOB, name: null }].sort(byHandle));
      expect(chats.get(group.guid)).toMatchObject({ displayName: 'Hiking Crew' });
      // And "Trailhead at 8?" keeps "Jane Doe" and its updatedAt.
      const trailheadAfter = (await cloudCopy('messages')).get(trailhead.guid);
      expect(trailheadAfter).toMatchObject({ senderName: 'Jane Doe' });
      expect(trailheadAfter?.['updatedAt']).toEqual(trailheadBefore['updatedAt']);
      // And the one-to-one chat, with no message synced since the change, is still "Jane Doe".
      expect(chats.get(direct.guid)).toMatchObject({ displayName: 'Jane Doe' });

      // When Jane texts the owner "Got it" in the one-to-one chat.
      const gotIt = mac.messages.write(direct, { text: 'Got it' });

      // Then within 5 seconds the cloud copy holds "Got it" as "Jane Smith", and the one-to-one chat is now "Jane
      // Smith".
      const { document: gotItStored } = await syncedWithinBudget('messages', gotIt.guid, gotIt.writtenAtMs);
      expect(gotItStored).toMatchObject({ text: 'Got it', senderName: 'Jane Smith' });
      const directAfter = (await cloudCopy('chats')).get(direct.guid);
      expect(directAfter).toMatchObject({ displayName: 'Jane Smith', participants: [{ handle: JANE, name: 'Jane Smith' }] });
      // And "Hi" keeps "Jane Doe".
      expect((await cloudCopy('messages')).get(hi.guid)).toMatchObject({ senderName: 'Jane Doe' });
    }, mac.appOptions);
  });
});

test("while the Contacts can't be read, texts still sync and each chat keeps the names already stored for it @TS011 @errorPath", async () => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold a card for Jane with her phone number.
    mac.contacts.addCard({ first: 'Jane', last: 'Doe', phones: ['(555) 123-4567'] });
    // And the Mac's Messages database holds a one-to-one chat with Jane and the group "Hiking Crew" with Jane and a
    // member with no card.
    const direct = mac.messages.oneToOneChat(JANE, 'iMessage');
    const group = mac.messages.groupChat([JANE, GROUP_MEMBER], 'iMessage', 'Hiking Crew');

    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // And Jane texted "Before" in the one-to-one chat and "Group before" in "Hiking Crew", both stored as "Jane Doe".
      const before = mac.messages.write(direct, { text: 'Before' });
      const groupBefore = mac.messages.write(group, { from: JANE, text: 'Group before' });
      for (const { guid, writtenAtMs } of [before, groupBefore]) {
        const { document } = await syncedWithinBudget('messages', guid, writtenAtMs);
        expect(document).toMatchObject({ senderName: 'Jane Doe' });
      }

      // When the Contacts can't be read, and Jane texts "During" and "Group during", and a new number texts in a new
      // chat.
      mac.contacts.makeUnreadable();
      const during = mac.messages.write(direct, { text: 'During' });
      const groupDuring = mac.messages.write(group, { from: JANE, text: 'Group during' });
      const newChat = mac.messages.oneToOneChat(NEW_NUMBER, 'iMessage');
      const hello = mac.messages.write(newChat, { text: 'Hello from a new number' });

      // Then within 5 seconds the cloud copy holds all three, each with senderName null.
      for (const { guid, writtenAtMs } of [during, groupDuring, hello]) {
        const { document } = await syncedWithinBudget('messages', guid, writtenAtMs);
        expect(document).toMatchObject({ senderName: null });
      }
      const chats = await cloudCopy('chats');
      // And the one-to-one chat with Jane still has displayName "Jane Doe" and her participant named "Jane Doe".
      expect(chats.get(direct.guid)).toMatchObject({ displayName: 'Jane Doe', participants: [{ handle: JANE, name: 'Jane Doe' }] });
      // And "Hiking Crew"'s participants are still Jane named "Jane Doe" and the other member named null.
      const groupParticipants = [...(chats.get(group.guid)?.['participants'] as { handle: string }[])].sort(byHandle);
      expect(groupParticipants).toEqual([{ handle: JANE, name: 'Jane Doe' }, { handle: GROUP_MEMBER, name: null }].sort(byHandle));
      // And the new chat has displayName null and its participant named null.
      expect(chats.get(newChat.guid)).toMatchObject({ displayName: null, participants: [{ handle: NEW_NUMBER, name: null }] });
      // And each of the three chats has lastMessageAt equal to its newest text's sentAt.
      expect(chats.get(direct.guid)).toMatchObject({ lastMessageAt: new Date(during.sentAtMs) });
      expect(chats.get(group.guid)).toMatchObject({ lastMessageAt: new Date(groupDuring.sentAtMs) });
      expect(chats.get(newChat.guid)).toMatchObject({ lastMessageAt: new Date(hello.sentAtMs) });
      // And the menu still shows "Linked".
      expect(menuShown(launched.app).lines[0]).toBe('Linked');

      // When the Contacts can be read again, and Jane texts "After" in the one-to-one chat.
      mac.contacts.makeReadableAgain();
      const after = mac.messages.write(direct, { text: 'After' });

      // Then within 5 seconds the cloud copy holds "After" as "Jane Doe", and "During" still has senderName null.
      const { document: afterStored } = await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
      expect(afterStored).toMatchObject({ text: 'After', senderName: 'Jane Doe' });
      expect((await cloudCopy('messages')).get(during.guid)).toMatchObject({ senderName: null });
    }, mac.appOptions);
  });
});
