// F008 TSM001: attachment captioning in live sync. With nothing saved, captioning is off: a message's attachment
// metadata (Messages attachment ID, name, MIME type) syncs at once with its body as text and no captioner runs (TS001).
// The owner saves a custom command in the Captioning window (captioning-support's stand-in for it): a new message's
// photo is captioned on the Mac, its caption stored on attachments[].caption and appended to its cloud-copy text as an
// "[Attachment] <caption>" line, the command given the file's path as its argument (TS003), while the messages after it
// wait and then arrive in ROWID order in one pass (TS004). Neither the command nor the file's path reaches the bridge
// or any log, nor the caption any log (TS009). An edit keeps the caption and an unsend keeps the attachments (TS010).
// The app cuts or leaves out attachment metadata beyond the bridge's limits (TS011). The Mac is a fixture
// (sync-call-record's recorded setup, with captioning-support's photos and fixture captioners); the cloud copy is read
// as an administrator.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_MIME_TYPE_LENGTH, MAX_NAME_LENGTH } from '../../function/src/api-contract.js';
import { CAPTION, everyBridgeDocument, fixtureExecutable, photoAttachment, PLACEHOLDER, TEST_TIMEOUT_MS, withCaptioning } from './captioning-support.js';
import {
  bridgeLogLinesWithin,
  bridgeLogSize,
  caughtUp,
  cloudCopy,
  expectEachStoredOnceInOrder,
  storedMatching,
  SYNC_BUDGET_MS,
  syncedWithinBudget,
  withCloudCopyReader,
  type FixtureAttachment,
  type WrittenMessage,
} from './support.js';
import { isWipeCall, withRecordedLinkedApp } from './sync-call-record.js';

// A caption of a screenshot of a verification text: a code and a keyword (F005's one-time-code rule).
const CODE_CAPTION = 'Verification code 482913';
// How long the slow captioner sleeps before it prints (TS004): past the sync budget "Before" may take, plus a margin,
// so it is still captioning once "Before" is in. Then how long the test waits for the held messages.
const SLOW_CAPTIONER_S = SYNC_BUDGET_MS / 1_000 + 3;
const AFTER_CAPTION_BUDGET_MS = SYNC_BUDGET_MS;

test('with nothing saved, captioning is off: a photo\'s metadata syncs at once with no caption, and no captioner runs @F008-TS001 @happyPath', async () => {
  // Given fake `claude` and `codex` executables on the captioner's search path, which record any run.
  const bin = await mkdtemp(join(tmpdir(), 'daemon-captioner-bin-'));
  try {
    const presets = [fixtureExecutable(bin, 'claude', { caption: CAPTION }), fixtureExecutable(bin, 'codex', { caption: CAPTION })];
    // And the app is linked as the owner, with no captioning file.
    await withRecordedLinkedApp(
      async ({ mac, jane, options }) => {
        // When Jane texts "Look" with one photo, and then a text.
        const photo = photoAttachment(dirname(options.messageSync.userDataDir));
        const look = mac.messages.write(jane, { text: `Look${PLACEHOLDER}`, attachments: [photo] });
        const text = mac.messages.write(jane, { text: 'Just text' });

        // Then within 5 seconds the cloud copy holds "Look" with its photo's metadata and no caption.
        const { document } = await syncedWithinBudget('messages', look.guid, look.writtenAtMs);
        expect([document['text'], document['attachments']]).toEqual(['Look', [{ guid: photo.guid, name: photo.transferName, mimeType: 'image/jpeg' }]]);
        // And the text-only message holds no attachments field.
        const { document: plain } = await syncedWithinBudget('messages', text.guid, text.writtenAtMs);
        expect(Object.keys(plain)).not.toContain('attachments');
        // And no captioner ran.
        expect(presets.map((preset) => preset.runs())).toEqual([[], []]);
      },
      { captionerSearchPath: [bin] },
    );
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

test('a custom command saved in the Captioning window captions a new photo, stored on the attachment and appended to the text @F008-TS003 @happyPath', { timeout: TEST_TIMEOUT_MS }, () =>
  // Given the app is linked as the owner, and the owner saved a custom command (a fixture script) in the Captioning
  // window.
  withCaptioning({ caption: CAPTION }, async ({ mac, jane, captioner, dir, syncCalls }) => {
    // When Jane texts "Look at this" with a photo.
    const photo = photoAttachment(dir);
    const look = mac.messages.write(jane, { text: `Look at this${PLACEHOLDER}`, attachments: [photo] });

    // Then the cloud copy holds it with the caption appended to its text and stored on its attachment.
    const stored = await storedMatching(look.guid, { text: `Look at this\n[Attachment] ${CAPTION}` }, look.writtenAtMs);
    expect(stored['attachments']).toEqual([{ guid: photo.guid, name: photo.transferName, mimeType: 'image/jpeg', caption: CAPTION }]);
    // And the command got the photo's path as its argument.
    expect(captioner.runs()).toEqual([[photo.filename]]);

    // When Jane sends a photo with no text.
    const only = photoAttachment(dir);
    const photoOnly = mac.messages.write(jane, { text: PLACEHOLDER, attachments: [only] });
    // Then its text is the caption line only.
    await storedMatching(photoOnly.guid, { text: `[Attachment] ${CAPTION}` }, photoOnly.writtenAtMs);

    // And no sync call carried a file's path or any attachment field but its ID, name, MIME type and caption.
    const pushed = syncCalls.calls.filter((call) => !isWipeCall(call));
    expect(pushed.filter(({ body }) => body.includes(photo.filename) || body.includes(only.filename))).toEqual([]);
    expect(new Set(pushed.flatMap(({ body }) => attachmentFields(body)))).toEqual(new Set(['guid', 'name', 'mimeType', 'caption']));
  }),
);

test('the messages after a photo being captioned wait, then arrive in ROWID order in one pass @F008-TS004 @happyPath', { timeout: TEST_TIMEOUT_MS }, () =>
  // Given the owner saved a slow custom command.
  withCaptioning({ caption: CAPTION, sleepS: SLOW_CAPTIONER_S }, ({ mac, jane, captioner, dir, syncCalls }) =>
    withCloudCopyReader(async (reader) => {
      // When Jane texts "Before", then a photo, then "One" and "Two", all at once.
      const [before, photo, one, two] = mac.messages.transaction(() => [
        mac.messages.write(jane, { text: 'Before' }),
        mac.messages.write(jane, { text: `Photo${PLACEHOLDER}`, attachments: [photoAttachment(dir)] }),
        mac.messages.write(jane, { text: 'One' }),
        mac.messages.write(jane, { text: 'Two' }),
      ]) as [WrittenMessage, WrittenMessage, WrittenMessage, WrittenMessage];

      // Then "Before" reaches the cloud copy while the photo is still being captioned.
      await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
      await vi.waitFor(() => expect(captioner.runs()).toHaveLength(1));
      expect(captioner.finished()).toBe(false);
      // And none of the photo, "One" and "Two" is in the cloud copy until the caption is done.
      const stored = await cloudCopy('messages');
      expect([photo, one, two].filter(({ guid }) => stored.has(guid))).toEqual([]);
      await vi.waitFor(() => expect(captioner.finished()).toBe(true), { timeout: SLOW_CAPTIONER_S * 2_000, interval: 100 });
      const finishedAtMs = Date.now();
      // Then all three arrive, the photo captioned, in one call, and the reader never saw one before an earlier one.
      const messages = await caughtUp(reader, [photo, one, two], finishedAtMs, AFTER_CAPTION_BUDGET_MS);
      expect(messages.get(photo.guid)?.['text']).toBe(`Photo\n[Attachment] ${CAPTION}`);
      expect(syncCalls.calls.filter(({ rowids }) => rowids.includes(photo.rowid)).map(({ rowids }) => rowids)).toEqual([[photo.rowid, one.rowid, two.rowid]]);
      expectEachStoredOnceInOrder(reader, messages, [before, photo, one, two]);
    }),
  ),
);

test('the custom command, the file\'s path and the caption stay on the Mac: in no bridge document and no log line @F008-TS009 @errorPath', { timeout: TEST_TIMEOUT_MS }, () =>
  // Given the owner saved a custom command in the Captioning window, and a photo was captioned.
  withCaptioning({ caption: CAPTION }, async ({ mac, jane, captioner, dir, launched }) => {
    const logOffset = await bridgeLogSize();
    const photo = photoAttachment(dir);
    const look = mac.messages.write(jane, { text: `Look${PLACEHOLDER}`, attachments: [photo] });
    await storedMatching(look.guid, { text: `Look\n[Attachment] ${CAPTION}` }, look.writtenAtMs);

    // Then no document in any of the bridge's collections holds the command or the file's path.
    const documents = JSON.stringify(await everyBridgeDocument());
    expect([documents.includes(captioner.command), documents.includes(photo.filename), documents.includes(dir)]).toEqual([false, false, false]);
    // And no line of the app's log or the bridge's holds the command, the file's path or the caption.
    const secrets = [captioner.command, photo.filename, dir, CAPTION];
    expect(launched.logs.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    await bridgeLogLinesWithin(logOffset, (lines) => {
      expect(lines.some((line) => line.includes('sync pushed:'))).toBe(true);
      expect(lines.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
    });
  }),
);

test('an edit of a captioned message keeps its caption line, and an unsend keeps its attachments @F008-TS010 @happyPath', { timeout: TEST_TIMEOUT_MS }, () =>
  // Given a captioned message "Look at this" with a photo in the cloud copy.
  withCaptioning({ caption: CAPTION }, async ({ mac, jane, dir }) => {
    const photo = photoAttachment(dir);
    const look = mac.messages.write(jane, { text: `Look at this${PLACEHOLDER}`, attachments: [photo] });
    const captioned = await storedMatching(look.guid, { text: `Look at this\n[Attachment] ${CAPTION}` }, look.writtenAtMs);

    // When Jane edits its body to "Look at that".
    const editedAtMs = mac.messages.edit(look, { text: `Look at that${PLACEHOLDER}` });
    // Then its text is the new body with the caption line, and its attachments are unchanged.
    const edited = await storedMatching(look.guid, { text: `Look at that\n[Attachment] ${CAPTION}`, editedAt: new Date(editedAtMs) }, editedAtMs, { before: captioned });
    expect(edited['attachments']).toEqual(captioned['attachments']);

    // When Jane unsends it.
    const unsentAtMs = mac.messages.unsend(look);
    // Then its text is null and it keeps its attachments, caption and all.
    const unsent = await storedMatching(look.guid, { text: null, retractedAt: new Date(unsentAtMs) }, unsentAtMs, { before: edited });
    expect(unsent['attachments']).toEqual(captioned['attachments']);
    // And a caption that is not code-like never flagged it as a one-time code.
    expect([captioned['isOtp'], edited['isOtp'], unsent['isOtp']]).toEqual([false, false, false]);
  }),
);

test('a caption holding a one-time code flags its message isOtp, and an edit of the body keeps it flagged @F008-TS010 @edgePath', { timeout: TEST_TIMEOUT_MS }, () =>
  // Given the owner saved a custom command whose caption reads like a verification code.
  withCaptioning({ caption: CODE_CAPTION }, async ({ mac, jane, dir }) => {
    // When Jane (a full phone number) texts "Look at this", not a one-time code on its own, with a photo.
    const look = mac.messages.write(jane, { text: `Look at this${PLACEHOLDER}`, attachments: [photoAttachment(dir)] });
    // Then the cloud copy holds it with the caption line, flagged isOtp.
    const captioned = await storedMatching(look.guid, { text: `Look at this\n[Attachment] ${CODE_CAPTION}` }, look.writtenAtMs);
    expect(captioned['isOtp']).toBe(true);

    // When Jane edits its body to "Look at that".
    const editedAtMs = mac.messages.edit(look, { text: `Look at that${PLACEHOLDER}` });
    // Then it keeps its caption line and stays flagged isOtp.
    const edited = await storedMatching(look.guid, { text: `Look at that\n[Attachment] ${CODE_CAPTION}`, editedAt: new Date(editedAtMs) }, editedAtMs, { before: captioned });
    expect(edited['isOtp']).toBe(true);
  }),
);

test('the app cuts or leaves out attachment metadata beyond the bridge\'s limits, so the bridge never refuses the message @F008-TS011 @edgePath', () =>
  // Given the app is linked as the owner, with captioning off.
  withRecordedLinkedApp(async ({ mac, jane }) => {
    // When Jane sends a message with 102 attachments: the first with an ID that holds "/", the second a name and a MIME
    // type over the bridge's limits, then hidden one and a link preview, and the rest plain.
    const long = { guid: 'at_long', filename: null, transferName: 'n'.repeat(MAX_NAME_LENGTH + 5), mimeType: `image/${'x'.repeat(MAX_MIME_TYPE_LENGTH)}` };
    const attachments: FixtureAttachment[] = [
      { guid: 'at/slash', filename: null, transferName: 'slash.jpeg', mimeType: 'image/jpeg' },
      long,
      { guid: 'at_hidden', filename: null, transferName: 'hidden.jpeg', mimeType: 'image/jpeg', hidden: true },
      { guid: 'at_preview', filename: null, transferName: 'ABC.pluginPayloadAttachment', mimeType: null },
      ...Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE }, (_, index) => ({ guid: `at_${index}`, filename: null, transferName: `${index}.jpeg`, mimeType: 'image/jpeg' })),
    ];
    const many = mac.messages.write(jane, { text: `Many${PLACEHOLDER}`, attachments });

    // Then the cloud copy holds the message with its first 100 attachments the bridge takes: the slash ID, the hidden
    // one and the link preview left out, the long name cut to the limit and the long MIME type null.
    const { document } = await syncedWithinBudget('messages', many.guid, many.writtenAtMs);
    const stored = document['attachments'] as { guid: string; name: string | null; mimeType: string | null }[];
    expect(stored).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(stored[0]).toEqual({ guid: 'at_long', name: 'n'.repeat(MAX_NAME_LENGTH), mimeType: null });
    expect(stored.slice(1).map(({ guid }) => guid)).toEqual(Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE - 1 }, (_, index) => `at_${index}`));
    expect(document['text']).toBe('Many');
  }),
);

/** The field names of every attachment a sync call's body carries. */
function attachmentFields(body: string): string[] {
  const { messages = [] } = JSON.parse(body) as { messages?: { attachments?: object[] }[] };
  return messages.flatMap(({ attachments = [] }) => attachments.flatMap((attachment) => Object.keys(attachment)));
}
