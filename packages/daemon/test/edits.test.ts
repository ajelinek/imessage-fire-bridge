// F006 TSM001, edits and unsends reach the stored message: an edit made on the owner's iPhone to a message already in
// the cloud copy lands on that message's document (its new text, isOtp, editedAt and a new updatedAt; the fields that
// identify it unchanged, and no new document) within the sync budget, and later passes and a restart of the app leave
// it as it is (TS001); an edit in the text column or only in attributedBody stores its new text with isOtp recomputed
// from it (TS002); an unsent message, as this macOS writes it or with a retract time, keeps its document, tapbacks and
// attachments, with text null and retractedAt the unsend time, and a sync call whose update would clear its editedAt
// is refused (400) and leaves it as it is (TS003); a text the app first reads after it was unsent (either shape), or
// with nothing else having happened to it, is stored as Messages now holds it (text, retractedAt, editedAt and
// replyToGuid), and later passes leave it as it is (TS010); an edit whose new text is over the bridge's limit is stored
// with text null and counted in the app's log by its ROWID once, with no part of the text in either log. The Mac is a fixture (sync-call-record's TSM004 setup, with
// the safety poll lengthened beyond the scenario); the cloud copy is read, and written, as an administrator.
import { expect, test, vi } from 'vitest';
import { MAX_TEXT_LENGTH } from '../../function/src/api-contract.js';
import { writeFirestoreDocument } from '../../function/test/support.js';
import { attributedBody } from './attributed-body-fixtures.js';
import { sentinelOfLength } from './sentinels.js';
import {
  bridgeLogSize,
  cloudCopy,
  expectNoSecretRunsInLogs,
  fieldsOf,
  JANE,
  LOG_WAIT_MS,
  storedMatching,
  storedWithText,
  syncedWithinBudget,
  type WrittenMessage,
} from './support.js';
import { appTestCredential, sendSyncCall, stopAndStart, tenSecondsAfterLinked, withRecordedLinkedApp } from './sync-call-record.js';

// Linking, the edit and the next text within their budgets, the restart and the wait after it, with room to spare.
const TEST_TIMEOUT_MS = 60_000;
// The fields that identify a stored message, which an edit leaves as they were.
const IDENTITY_FIELDS = ['rowid', 'chatGuid', 'isFromMe', 'sentAt', 'service'];
// The fields an edit sets, which later passes and a restart leave as they were.
const EDIT_FIELDS = ['text', 'editedAt', 'updatedAt'];
// From the app's start again, a text first read then is in the cloud copy within this long.
const FIRST_READ_BUDGET_MS = 10_000;
// The fields a first-read text is stored with, which later passes leave as they were.
const FIRST_READ_FIELDS = ['text', 'retractedAt', 'updatedAt'];

// The app's line counting the messages stored without their text, by ROWID.
const WITHHELD_LINE = /^message sync stored (\d+) messages? without (?:its|their) text: rows (.+)$/;

// The Examples form for an edit that leaves the text column NULL and is stored only in attributedBody.
const ATTRIBUTED_BODY_ONLY = 'stored only in the attributed body';

// @TS002's Examples: who sent the message (the other person, or the owner from their iPhone), its text and isOtp
// before the edit, the edited text, whether the edit is in the text column or only in attributedBody, and the isOtp
// the edit leaves.
const EDITS: { sender: string; fromMe: boolean; original: string; before: boolean; edited: string; form: string; flagged: boolean }[] = [
  { sender: '"+15551234567"', fromMe: false, original: 'Your code is coming', before: false, edited: 'Your code is 482913', form: 'in the text column', flagged: true },
  { sender: "the owner, from the owner's iPhone", fromMe: true, original: 'Running late', before: false, edited: 'Running late, 10 min', form: ATTRIBUTED_BODY_ONLY, flagged: false },
  { sender: '"+15551234567"', fromMe: false, original: 'Code: 482913', before: true, edited: 'Never mind', form: 'in the text column', flagged: false },
];

// @TS003's Examples: how Messages records the unsend, in date_edited as this macOS writes it, or in date_retracted.
const UNSENDS: { shape: string; retractTime: boolean }[] = [
  { shape: 'as this macOS writes it', retractTime: false },
  { shape: 'with a retract time', retractTime: true },
];
// @TS010's Examples: what happened to "Lunch at noon?" before the app first read it: nothing else, or an unsend as
// this macOS writes it (in date_edited, whose editedAt is not checked) or with a retract time.
const FIRST_READS: { history: string; unsend?: { retractTime: boolean } }[] = [
  { history: 'nothing else happened to it' },
  { history: 'it was unsent', unsend: { retractTime: false } },
  { history: 'it was unsent with a retract time', unsend: { retractTime: true } },
];
// The attachments entry the test adds to the stored message as an administrator (the stand-in for F008's synced
// attachments), as a Firestore REST value, and as the cloud copy reads it.
const ATTACHMENT_FIELD = { arrayValue: { values: [{ mapValue: { fields: { guid: { stringValue: 'att-1' }, mimeType: { stringValue: 'image/jpeg' } } } }] } };
const ATTACHMENT_VALUE = [{ guid: 'att-1', mimeType: 'image/jpeg' }];

test(
  'the owner fixes a typo from their iPhone, and the stored message shows the new text once and stays that way across later passes and a restart @TS001 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched, keychain, options }) => {
      // And the owner sent "Dinner at 6?" from the owner's iPhone to "+15551234567", which is in the cloud copy with
      // text "Dinner at 6?".
      const dinner = mac.messages.write(jane, { text: 'Dinner at 6?', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', dinner.guid, dinner.writtenAtMs);
      expect(sent['text']).toBe('Dinner at 6?');

      // When the owner edits "Dinner at 6?" to "Dinner at 7?" from the owner's iPhone.
      const editedAtMs = mac.messages.edit(dinner, { text: 'Dinner at 7?' });
      // Then within 5 seconds that message in the cloud copy, under the same Messages ID, has text "Dinner at 7?", isOtp
      // false, editedAt the row's edit time to the millisecond, and a new updatedAt.
      const edited = await storedWithText(dinner.guid, 'Dinner at 7?', editedAtMs, { before: sent });
      expect(edited).toMatchObject({ text: 'Dinner at 7?', isOtp: false, editedAt: new Date(editedAtMs) });
      // And its rowid, chatGuid, isFromMe, sentAt and service are unchanged.
      expect(fieldsOf(edited, IDENTITY_FIELDS)).toEqual(fieldsOf(sent, IDENTITY_FIELDS));
      // And the cloud copy holds exactly 1 message.
      expect([...(await cloudCopy('messages')).keys()]).toEqual([dinner.guid]);

      // When "+15551234567" texts the owner "Perfect".
      const perfect = mac.messages.write(jane, { text: 'Perfect' });
      // Then within 5 seconds the cloud copy holds "Perfect".
      await syncedWithinBudget('messages', perfect.guid, perfect.writtenAtMs);
      // And "Dinner at 7?" still has the same text, editedAt and updatedAt as after its edit.
      expect(fieldsOf((await cloudCopy('messages')).get(dinner.guid), EDIT_FIELDS)).toEqual(fieldsOf(edited, EDIT_FIELDS));

      // When the app is restarted.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: () => Promise.resolve(),
          resumed: async (_resumedAtMs, restarted) => {
            // Then 10 seconds after the menu shows "Linked" again, "Dinner at 7?" still has the same text, editedAt and
            // updatedAt as after its edit.
            await tenSecondsAfterLinked(restarted);
            const messages = await cloudCopy('messages');
            expect(fieldsOf(messages.get(dinner.guid), EDIT_FIELDS)).toEqual(fieldsOf(edited, EDIT_FIELDS));
            // And the cloud copy holds exactly 2 messages.
            expect([...messages.keys()].sort()).toEqual([dinner.guid, perfect.guid].sort());
          },
        },
      );
    });
  },
);

test.each(EDITS)(
  'an edit to "$edited" $form is stored with that text and isOtp $flagged @TS002 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ fromMe, original, before, edited, form, flagged }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And the sender sent the original, which is in the cloud copy with isOtp as before.
      const message = mac.messages.write(jane, { text: original, fromMe });
      const { document: sent } = await syncedWithinBudget('messages', message.guid, message.writtenAtMs);
      expect(sent).toMatchObject({ text: original, isOtp: before });

      // When the sender edits the original to the edited text, in the text column or only in attributedBody.
      const body = form === ATTRIBUTED_BODY_ONLY ? { text: null, attributedBody: attributedBody(edited) } : { text: edited };
      const editedAtMs = mac.messages.edit(message, body);
      // Then within 5 seconds that message in the cloud copy has the edited text, isOtp as flagged, editedAt the row's
      // edit time and a new updatedAt.
      const stored = await storedWithText(message.guid, edited, editedAtMs, { before: sent });
      expect(stored).toMatchObject({ text: edited, isOtp: flagged, editedAt: new Date(editedAtMs) });
      // And the cloud copy holds exactly 1 message.
      expect([...(await cloudCopy('messages')).keys()]).toEqual([message.guid]);
    });
  },
);

test(
  "an edit to a text over the bridge's limit is stored without its text, counted once by its ROWID, and logged with no part of it @TS002 @edgePath",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withRecordedLinkedApp(async ({ mac, jane, launched }) => {
      // Given "Dinner at 6?" is in the cloud copy.
      const dinner = mac.messages.write(jane, { text: 'Dinner at 6?', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', dinner.guid, dinner.writtenAtMs);
      const logOffset = await bridgeLogSize();
      const logsBefore = launched.logs.length;
      const withheldCounts = (): string[] => launched.logs.slice(logsBefore).flatMap((line) => WITHHELD_LINE.exec(line)?.slice(1) ?? []);

      // When the owner edits it, from the owner's iPhone, to a text one character over the bridge's limit, made of a
      // sentinel.
      const secret = sentinelOfLength(MAX_TEXT_LENGTH + 1);
      const editedAtMs = mac.messages.edit(dinner, { text: secret });
      // Then within 5 seconds that message in the cloud copy has text null, editedAt the row's edit time and a new
      // updatedAt.
      const edited = await storedWithText(dinner.guid, null, editedAtMs, { before: sent });
      expect(edited).toMatchObject({ text: null, editedAt: new Date(editedAtMs) });
      // And the app's log holds a line counting 1 message stored without its text, with its ROWID.
      await vi.waitFor(() => expect(withheldCounts()).toEqual(['1', String(dinner.rowid)]), { timeout: LOG_WAIT_MS });

      // When "+15551234567" texts the owner "Perfect".
      const perfect = mac.messages.write(jane, { text: 'Perfect' });
      // Then within 5 seconds the cloud copy holds "Perfect", and the edited message keeps its text, editedAt and
      // updatedAt.
      await syncedWithinBudget('messages', perfect.guid, perfect.writtenAtMs);
      expect(fieldsOf((await cloudCopy('messages')).get(dinner.guid), EDIT_FIELDS)).toEqual(fieldsOf(edited, EDIT_FIELDS));
      // And the app's log still counts it exactly once.
      expect(withheldCounts()).toEqual(['1', String(dinner.rowid)]);
      // And neither the app's log nor the bridge's log contains any part of the edited text.
      await expectNoSecretRunsInLogs(launched.logs, logOffset, [secret]);
    });
  },
);

test.each(UNSENDS)(
  'an unsent message, $shape, keeps its place, its tapbacks and its attachments but loses its text @TS003 @happyPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ retractTime }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane }) => {
      // And the owner sent "Wrong chat, sorry" from the owner's iPhone to "+15551234567", which is in the cloud copy.
      const wrong = mac.messages.write(jane, { text: 'Wrong chat, sorry', fromMe: true });
      const { document: sent } = await syncedWithinBudget('messages', wrong.guid, wrong.writtenAtMs);
      // And "+15551234567" loves "Wrong chat, sorry" with a tapback, which is in its reactions in the cloud copy.
      const love = mac.messages.tapback(jane, JANE, wrong, { quoting: 'Wrong chat, sorry' });
      await storedMatching(wrong.guid, { reactions: [{ from: JANE, type: 'love', at: new Date(love.sentAtMs) }] }, love.writtenAtMs);
      // And the stored message has an attachments entry.
      await writeFirestoreDocument(`messages/${encodeURIComponent(wrong.guid)}`, { attachments: ATTACHMENT_FIELD });

      // When the owner unsends "Wrong chat, sorry" from the owner's iPhone, as this macOS writes it or with a retract time.
      const unsentAtMs = mac.messages.unsend(wrong, { retractTime });
      // Then within 5 seconds that message in the cloud copy, under the same Messages ID, has text null, retractedAt the
      // row's edit or retract time to the millisecond, and a new updatedAt.
      const unsent = await storedWithText(wrong.guid, null, unsentAtMs, { before: sent });
      expect(unsent).toMatchObject({ text: null, retractedAt: new Date(unsentAtMs) });
      // And its rowid, chatGuid, isFromMe and sentAt are unchanged.
      expect(fieldsOf(unsent, IDENTITY_FIELDS)).toEqual(fieldsOf(sent, IDENTITY_FIELDS));
      // And its reactions still hold exactly the love from "+15551234567".
      expect(unsent['reactions']).toEqual([{ from: JANE, type: 'love', at: new Date(love.sentAtMs) }]);
      // And its attachments still hold exactly the attachments entry.
      expect(unsent['attachments']).toEqual(ATTACHMENT_VALUE);
      // And the cloud copy holds exactly 1 message.
      expect([...(await cloudCopy('messages')).keys()]).toEqual([wrong.guid]);
    });
  },
);

test(
  'a sync call whose update would clear a stored edit time is refused, and the edited message stays as it is @TS003',
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withRecordedLinkedApp(async ({ mac, jane, keychain }) => {
      // Given "Dinner at 6?" is in the cloud copy, and its edit to "Dinner at 7?" is stored with its edit time.
      const dinner = mac.messages.write(jane, { text: 'Dinner at 6?', fromMe: true });
      await syncedWithinBudget('messages', dinner.guid, dinner.writtenAtMs);
      const editedAtMs = mac.messages.edit(dinner, { text: 'Dinner at 7?' });
      const edited = await storedWithText(dinner.guid, 'Dinner at 7?', editedAtMs);

      // When a sync call with the app's test token carries an update of that message with editedAt null.
      const body = JSON.stringify({ messages: [], chats: [], updates: [{ messageGuid: dinner.guid, editedAt: null }] });
      const response = await sendSyncCall(await appTestCredential(keychain), body);
      // Then the bridge refuses it as a bad request, and the message keeps its text, editedAt and updatedAt.
      expect(response.status).toBe(400);
      expect(fieldsOf((await cloudCopy('messages')).get(dinner.guid), EDIT_FIELDS)).toEqual(fieldsOf(edited, EDIT_FIELDS));
    });
  },
);

test.each(FIRST_READS)(
  'a text the app first reads after $history is stored as Messages now holds it, and later passes leave it as it is @TS010 @edgePath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ unsend }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(async ({ mac, jane, launched, keychain, options }) => {
      let written: WrittenMessage | undefined;
      let unsentAtMs: number | undefined;
      // And the app's main process is stopped.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: async () => {
            // When "+15551234567" texts the owner "Lunch at noon?".
            written = mac.messages.write(jane, { text: 'Lunch at noon?' });
            // And <change>: nothing else happens to it, or "+15551234567" unsends it, as this macOS writes it or with a
            // retract time.
            if (unsend !== undefined) unsentAtMs = mac.messages.unsend(written, unsend);
          },
          // And the app's main process is started again.
          resumed: async (resumedAtMs) => {
            const lunch = written as WrittenMessage;
            // Then within 10 seconds the cloud copy holds that text exactly once, under its Messages ID, with the
            // table's text, retractedAt and editedAt, and replyToGuid null.
            const fields = {
              text: unsend === undefined ? 'Lunch at noon?' : null,
              retractedAt: unsentAtMs === undefined ? null : new Date(unsentAtMs),
              ...(unsend?.retractTime === false ? {} : { editedAt: null }),
              replyToGuid: null,
            };
            const stored = await storedMatching(lunch.guid, fields, resumedAtMs, { budgetMs: FIRST_READ_BUDGET_MS });
            // And the cloud copy holds exactly 1 message.
            expect([...(await cloudCopy('messages')).keys()]).toEqual([lunch.guid]);

            // When "+15551234567" texts the owner "Next".
            const next = mac.messages.write(jane, { text: 'Next' });
            // Then within 5 seconds the cloud copy holds "Next", and "Lunch at noon?" still has the same text,
            // retractedAt and updatedAt as when it was first stored.
            await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
            expect(fieldsOf((await cloudCopy('messages')).get(lunch.guid), FIRST_READ_FIELDS)).toEqual(fieldsOf(stored, FIRST_READ_FIELDS));
          },
        },
      );
    });
  },
);
