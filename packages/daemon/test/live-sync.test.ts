// F005 TSM001: once linked, new rows in the Mac's Messages database reach the bridge's cloud copy within seconds,
// filed under their chat with the Contacts names. The Mac is a fixture (sync-support's withMacFixture): a chat.db and
// an AddressBook source database in temp folders, written by the test as Messages and Contacts would. The cloud copy
// is read as an administrator on the Firestore emulator.
import type { FetchLike } from '@modelcontextprotocol/client';
import { expect, test } from 'vitest';
import {
  clearCloudCopy,
  cloudCopy,
  expectTimeBetween,
  linkOwner,
  menuShown,
  OUTAGE_RETRY_MS,
  switchableBridge,
  syncedWithinBudget,
  waitForMenuLines,
  withLaunchedApp,
  withMacFixture,
  type SwitchableBridge,
} from './support.js';
import { attributedBody, MEDIUM_BLOB, MEDIUM_TEXT, SHORT_BLOB, SHORT_TEXT, textOfBytes } from './attributed-body-fixtures.js';

const JANE = '+15551234567';
// The owner's reply comes this long after Jane's text (its sent time; the test does not wait).
const REPLY_AFTER_MS = 30_000;
const PUSH_PATH = '/trpc/sync.pushMessages';
const SYNC_STARTED_LINE = 'message sync started';
// Messages' object-replacement placeholder for an attachment, in the text of a photo-only message.
const ATTACHMENT_PLACEHOLDER = '\uFFFC';
const EMOJI_TEXT = 'On my way 🚗💨 see you at 7 🍝👍🏽';
const TEXT_200_BYTES = textOfBytes(200);
const TEXT_70000_BYTES = textOfBytes(70_000);

// @TS002's Examples: how each message is stored in chat.db (text column, attributedBody) and the text it syncs as.
const TEXT_FORMS: { form: string; text: string | null; attributedBody?: Buffer; expected: string | null }[] = [
  { form: 'in the plain text column', text: 'Running late, 10 min ', expected: 'Running late, 10 min ' },
  { form: 'stored only in the attributed body, short', text: null, attributedBody: SHORT_BLOB, expected: SHORT_TEXT },
  { form: 'stored only in the attributed body, medium', text: null, attributedBody: MEDIUM_BLOB, expected: MEDIUM_TEXT },
  { form: 'with emoji', text: null, attributedBody: attributedBody(EMOJI_TEXT), expected: EMOJI_TEXT },
  { form: 'longer than 127 bytes', text: null, attributedBody: attributedBody(TEXT_200_BYTES), expected: TEXT_200_BYTES },
  { form: 'longer than 65,535 bytes', text: null, attributedBody: attributedBody(TEXT_70000_BYTES), expected: TEXT_70000_BYTES },
  { form: 'that is only a photo', text: ATTACHMENT_PLACEHOLDER, attributedBody: attributedBody(ATTACHMENT_PLACEHOLDER), expected: null },
];

const GROUP_MEMBER = '+15550001111';
// A photo with no text: the attachment flag set, and only the attachment placeholder as text.
const PHOTO = { text: ATTACHMENT_PLACEHOLDER, attributedBody: attributedBody(ATTACHMENT_PLACEHOLDER), attachment: true };
// A service chat.db might name that the app does not know.
const UNKNOWN_SERVICE = 'NotAService';
// @TS003's Examples: the chat (its service, and whether it is a group with GROUP_MEMBER too), the message, and the service it syncs with.
const SERVICES: { chat: string; chatService: string; group: boolean; message: string; photo: boolean; service: string }[] = [
  { chat: 'a one-to-one iMessage chat', chatService: 'iMessage', group: false, message: 'text', photo: false, service: 'iMessage' },
  { chat: 'a one-to-one RCS chat', chatService: 'RCS', group: false, message: 'text', photo: false, service: 'RCS' },
  { chat: 'a one-to-one SMS chat', chatService: 'SMS', group: false, message: 'text', photo: false, service: 'SMS' },
  { chat: 'a one-to-one SMS chat', chatService: 'SMS', group: false, message: 'photo with no text', photo: true, service: 'MMS' },
  { chat: 'an unnamed SMS group chat that also has +15550001111', chatService: 'SMS', group: true, message: 'text', photo: false, service: 'MMS' },
];

test("a text from Jane and the owner's reply each reach the cloud copy within seconds, filed under their chat with Jane's name @TS001 @happyPath", async () => {
  // Given the bridge on the emulator suite and the owner's account (the emulator owner), with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Contacts hold a card for "Jane Doe" with the phone number "(555) 123-4567".
    mac.contacts.addCard({ first: 'Jane', last: 'Doe', phones: ['(555) 123-4567'] });
    // And the Mac's Messages database already holds 3 messages in a one-to-one iMessage chat with Jane.
    const chat = mac.messages.oneToOneChat(JANE, 'iMessage');
    const earlier = ['Are you around?', 'Call me later', 'Thanks!'].map((text) => mac.messages.write(chat, { text }));

    // And the app has never synced with this bridge (a fresh app data folder), and is linked as the owner.
    await withLaunchedApp(async (launched) => {
      const { app } = launched;
      await linkOwner(launched);

      // When Jane texts the owner "Dinner at 7?" over iMessage.
      const dinner = mac.messages.write(chat, { text: 'Dinner at 7?' });

      // Then within 5 seconds the cloud copy holds that message under its Messages ID, with every field as written.
      const { document: message, foundAtMs } = await syncedWithinBudget('messages', dinner.guid, dinner.writtenAtMs);
      expect(message).toMatchObject({
        chatGuid: chat.guid,
        rowid: dinner.rowid,
        isFromMe: false,
        senderHandle: JANE,
        senderName: 'Jane Doe',
        service: 'iMessage',
        text: 'Dinner at 7?',
        isOtp: false,
        sentAt: new Date(dinner.sentAtMs),
        deliveredAt: null,
        readAt: null,
        error: 0,
        schemaVersion: 1,
      });
      expectTimeBetween(message['updatedAt'], dinner.writtenAtMs, foundAtMs);

      // And the cloud copy holds the chat under its chat ID, named for Jane.
      const chats = await cloudCopy('chats');
      expect(chats.get(chat.guid)).toMatchObject({
        service: 'iMessage',
        isGroup: false,
        displayName: 'Jane Doe',
        participants: [{ handle: JANE, name: 'Jane Doe' }],
        participantHandles: [JANE],
        lastMessageAt: new Date(dinner.sentAtMs),
        schemaVersion: 1,
      });
      expectTimeBetween(chats.get(chat.guid)?.['syncedAt'], dinner.writtenAtMs, foundAtMs);

      // And none of the 3 earlier messages is in the cloud copy.
      const messages = await cloudCopy('messages');
      expect(earlier.filter(({ guid }) => messages.has(guid))).toEqual([]);

      // When the owner replies "Sounds good" from the owner's iPhone, 30 seconds later.
      const reply = mac.messages.write(chat, { text: 'Sounds good', fromMe: true, sentAtMs: dinner.sentAtMs + REPLY_AFTER_MS });

      // Then within 5 seconds the cloud copy holds the reply under its Messages ID, in the same chat, as the owner's.
      const { document: stored, foundAtMs: replyFoundAtMs } = await syncedWithinBudget('messages', reply.guid, reply.writtenAtMs);
      expect(stored).toMatchObject({ chatGuid: chat.guid, isFromMe: true, senderHandle: null, senderName: null, text: 'Sounds good', isOtp: false });

      // And the chat's lastMessageAt is now the reply's sentAt, and its participants are still only Jane.
      const after = (await cloudCopy('chats')).get(chat.guid);
      expect(after).toMatchObject({ lastMessageAt: new Date(reply.sentAtMs), participants: [{ handle: JANE, name: 'Jane Doe' }], participantHandles: [JANE] });
      expectTimeBetween(after?.['syncedAt'], reply.writtenAtMs, replyFoundAtMs);

      // And the cloud copy holds exactly 2 messages and 1 chat.
      expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([dinner.guid, reply.guid].sort());
      expect([...(await cloudCopy('chats')).keys()]).toEqual([chat.guid]);

      // And the menu still shows "Linked".
      expect(menuShown(app).lines[0]).toBe('Linked');
    }, mac.appOptions);
  });
});

test.each(TEXT_FORMS)('a text $form reaches the cloud copy exactly as written @TS002 @happyPath', async ({ text, attributedBody, expected }) => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    const chat = mac.messages.oneToOneChat(JANE, 'iMessage');
    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When "+15551234567" texts the owner a message stored in this form.
      const written = mac.messages.write(chat, { text, attributedBody });

      // Then within 5 seconds the cloud copy holds that message with its text exactly as written.
      const { document } = await syncedWithinBudget('messages', written.guid, written.writtenAtMs);
      expect(document['text']).toBe(expected);
      // And it holds no attachment fields.
      expect(Object.keys(document).filter((field) => /attach/i.test(field))).toEqual([]);
    }, mac.appOptions);
  });
});

test('the long texts are the byte lengths the length prefixes need @TS002', () => {
  expect([TEXT_200_BYTES, TEXT_70000_BYTES].map((text) => Buffer.byteLength(text, 'utf8'))).toEqual([200, 70_000]);
  expect([TEXT_200_BYTES, TEXT_70000_BYTES].map((text) => /^ \S.*\S  $/s.test(text))).toEqual([true, true]);
  expect(attributedBody(MEDIUM_TEXT)).toEqual(MEDIUM_BLOB);
});

test.each(SERVICES)('a $message in $chat is stored with the service "$service" @TS003 @happyPath', async ({ chatService, group, photo, service }) => {
  // Given the bridge on the emulator suite, with an empty cloud copy.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    // And the Mac's Messages database holds this chat with "+15551234567".
    const chat = group ? mac.messages.groupChat([JANE, GROUP_MEMBER], chatService) : mac.messages.oneToOneChat(JANE, chatService);
    // And the app is linked as the owner.
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When "+15551234567" sends the owner this message in that chat.
      const written = mac.messages.write(chat, photo ? PHOTO : { text: 'Running late, 10 min' });

      // Then within 5 seconds the cloud copy holds that message with this service.
      const { document } = await syncedWithinBudget('messages', written.guid, written.writtenAtMs);
      expect(document['service']).toBe(service);
      // And its chat in the cloud copy has isGroup as the chat is.
      expect((await cloudCopy('chats')).get(chat.guid)?.['isGroup']).toBe(group);
    }, mac.appOptions);
  });
});

test('a message with no service column takes its chat\'s, and one on a service the app does not know is skipped without holding up later ones @TS003', async () => {
  // Given an empty cloud copy, an SMS chat with Jane and a chat on a service the app does not know, and the app linked.
  await clearCloudCopy();
  await withMacFixture(async (mac) => {
    const sms = mac.messages.oneToOneChat(JANE, 'SMS');
    const unknown = mac.messages.oneToOneChat(GROUP_MEMBER, UNKNOWN_SERVICE);
    await withLaunchedApp(async (launched) => {
      await linkOwner(launched);

      // When a row with no service column, a row in the unknown chat and then a text from Jane are written.
      const noService = mac.messages.write(sms, { text: 'No service column', service: null });
      const skipped = mac.messages.write(unknown, { text: 'Unknown service' });
      const later = mac.messages.write(sms, { text: 'Still there?' });

      // Then the later text still reaches the cloud copy, and the row with no service column is stored with its chat's.
      await syncedWithinBudget('messages', later.guid, later.writtenAtMs);
      const messages = await cloudCopy('messages');
      expect(messages.get(noService.guid)?.['service']).toBe('SMS');
      // And the unknown row is not stored, and the app's log counts it.
      expect(messages.has(skipped.guid)).toBe(false);
      expect(launched.logs.filter((line) => line.includes('skipped 1 message with an unknown service'))).toHaveLength(1);
    }, mac.appOptions);
  });
});

test('leaving Linked while a push is in flight and linking again never runs two sync passes at once @TS001', async () => {
  // Given an empty cloud copy, a chat with Jane, and the app linked as the owner through a bridge the test can switch off.
  await clearCloudCopy();
  const bridge = await switchableBridge();
  const pushes = countingPushes(bridge);
  await withMacFixture(async (mac) => {
    const chat = mac.messages.oneToOneChat(JANE, 'iMessage');
    await withLaunchedApp(
      async (launched) => {
        const { app, logs } = launched;
        await linkOwner(launched);
        const syncStarts = (): number => logs.filter((line) => line.includes(SYNC_STARTED_LINE)).length;

        // When Jane texts, and the bridge stores the message but its answer is held.
        const held = bridge.holdAnswers(PUSH_PATH);
        const first = mac.messages.write(chat, { text: 'Dinner at 7?' });
        await held.answered;
        // And the bridge stops answering, so the next bridge-session refresh fails and the app leaves Linked.
        bridge.stopAnswering();
        await waitForMenuLines(app, ['Needs attention: bridge unreachable']);
        // And Jane texts again, and the bridge answers again, so the app links again.
        const second = mac.messages.write(chat, { text: 'Or 8?' });
        bridge.answerAgain();
        await waitForMenuLines(app, ['Linked']);

        // Then no new sync starts while the earlier pass still waits for the bridge's answer.
        expect(syncStarts()).toBe(1);
        // When the held answer reaches the app.
        const releasedAtMs = Date.now();
        held.release();

        // Then Jane's second text reaches the cloud copy, sent after the first was confirmed.
        await syncedWithinBudget('messages', second.guid, releasedAtMs);
        expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([first.guid, second.guid].sort());
        // And at most one push was ever in flight, and each message was pushed once.
        expect(pushes.mostInFlight()).toBe(1);
        expect(pushes.calls()).toBe(2);
        expect(syncStarts()).toBe(2);
      },
      { ...mac.appOptions, fetch: pushes.fetch, isOnline: bridge.isOnline, retryDelayMs: OUTAGE_RETRY_MS },
    );
  });
});

// The stand-in's fetch, counting the sync pushes made through it and the most that were in flight at once.
function countingPushes(bridge: SwitchableBridge): { fetch: FetchLike; calls: () => number; mostInFlight: () => number } {
  let calls = 0;
  let inFlight = 0;
  let most = 0;
  const fetch: FetchLike = async (url, init) => {
    if (new URL(url).pathname !== PUSH_PATH) return bridge.fetch(url, init);
    calls += 1;
    inFlight += 1;
    most = Math.max(most, inFlight);
    try {
      return await bridge.fetch(url, init);
    } finally {
      inFlight -= 1;
    }
  };
  return { fetch, calls: () => calls, mostInFlight: () => most };
}
