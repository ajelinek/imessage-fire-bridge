// F008 TSM002: when captioning does not go as planned. A captioner that exits non-zero or prints nothing leaves its
// photo uncaptioned at once, and one that runs past the caption wait (shortened here), or exits leaving a child that
// holds its output open, is killed with its children at the wait's end; either way the photo syncs with its body as
// text and its metadata without a caption, the messages after it follow, and the failure's log line carries only its
// kind, exit code and duration (TS005). A history load and a rebuild's reload caption nothing and wait for nothing,
// while the live rows after them are captioned (TS006). The Mac is a fixture (sync-call-record's recorded setup, with
// captioning-support's photos and fixture captioners); the cloud copy is read as an administrator.
import { dirname } from 'node:path';
import { expect, test, vi } from 'vitest';
import { chooseCaptioning, customCommand, fixtureCaptioner, photoAttachment, processGone, withCaptioning, type CaptionerBehavior, type FixtureCaptioner } from './captioning-support.js';
import { chooseRebuildInAlert } from './history-support.js';
import { cloudCopy, storedMatching, SYNC_BUDGET_MS, syncedWithinBudget, waitForUpToDate, type WrittenMessage } from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

const PLACEHOLDER = '￼';
const CAPTION = 'A red bicycle leaning on a brick wall.';
// The caption wait, shortened from production's 2 minutes for the timeout row.
const SHORT_WAIT_MS = 1_500;
const TEST_TIMEOUT_MS = 60_000;
// The app's log line for a failed caption: only the row, the failure's kind and exit code, and the duration.
const FAILED_LINE = /^attachment caption failed for row (\d+): (.+) after \d+ ms$/;
// A load or reload of the fixture's few rows is done well within this long.
const UP_TO_DATE_WAIT_MS = 30_000;

const FAILURES: { failure: string; behavior: CaptionerBehavior; reason: string; waitMs?: number }[] = [
  { failure: 'exits non-zero', behavior: { caption: 'Ignored output', exitCode: 3 }, reason: 'exited 3' },
  { failure: 'prints nothing', behavior: {}, reason: 'printed nothing' },
  { failure: 'runs past the wait', behavior: { caption: 'Too late', sleepS: 30, startsChild: true }, reason: 'timed out', waitMs: SHORT_WAIT_MS },
  // The captioner itself exits at once, but its child holds its output open past the wait.
  { failure: 'exits leaving a child holding its output', behavior: { caption: 'Too late', startsChild: true }, reason: 'timed out', waitMs: SHORT_WAIT_MS },
];

test.each(FAILURES)(
  'a captioner that $failure leaves the photo uncaptioned, and the messages after it follow @F008-TS005 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  ({ behavior, reason, waitMs }) =>
    // Given the owner saved a custom command that behaves as the row says.
    withCaptioning(
      behavior,
      async ({ mac, jane, captioner, dir, launched }) => {
        // When Jane sends a photo with "Photo", then "One" and "Two", at once.
        const photo = photoAttachment(dir);
        const [captioned, one, two] = mac.messages.transaction(() => [
          mac.messages.write(jane, { text: `Photo${PLACEHOLDER}`, attachments: [photo] }),
          mac.messages.write(jane, { text: 'One' }),
          mac.messages.write(jane, { text: 'Two' }),
        ]) as [WrittenMessage, WrittenMessage, WrittenMessage];

        // Then the photo syncs with its body as text and its metadata with no caption: at once, or at the wait's end.
        const { document, foundAtMs } = await syncedWithinBudget('messages', captioned.guid, captioned.writtenAtMs + (waitMs ?? 0));
        expect([document['text'], document['attachments']]).toEqual(['Photo', [{ guid: photo.guid, name: photo.transferName, mimeType: 'image/jpeg' }]]);
        if (waitMs !== undefined) expect(foundAtMs - captioned.writtenAtMs).toBeGreaterThanOrEqual(waitMs);
        // And "One" and "Two" follow.
        for (const text of [one, two]) await syncedWithinBudget('messages', text.guid, foundAtMs);
        // And a captioner that ran past the wait was killed, with its child.
        if (waitMs !== undefined) await expectAllGone(captioner);
        // And the app logged the failure by its row, kind and duration only: never the command, the path or the output.
        expect(launched.logs.filter((line) => FAILED_LINE.test(line)).map((line) => FAILED_LINE.exec(line)?.slice(1))).toEqual([[String(captioned.rowid), reason]]);
        const secrets = [captioner.command, photo.filename, dir, 'Ignored output', 'Too late'];
        expect(launched.logs.filter((line) => secrets.some((secret) => line.includes(secret)))).toEqual([]);
      },
      waitMs === undefined ? {} : { captionWaitMs: waitMs },
    ),
);

test('a history load and a rebuild\'s reload caption nothing, and the live photos after them are captioned @F008-TS006 @happyPath', { timeout: TEST_TIMEOUT_MS }, () => {
  let captioner: FixtureCaptioner | undefined;
  const history: { photo: WrittenMessage; guid: string }[] = [];
  return withRecordedLinkedApp(
    async ({ mac, jane, launched, alerts, options }) => {
      const { app } = launched;
      const dir = dirname(options.messageSync.userDataDir);
      // Then once the first-run load is done, no captioner has run, and each photo of the history is stored with its
      // metadata and no caption.
      await waitForUpToDate(app, UP_TO_DATE_WAIT_MS);
      expect(captioner?.runs()).toEqual([]);
      const loaded = await cloudCopy('messages');
      expect(history.map(({ photo, guid }) => [loaded.get(photo.guid)?.['text'], captionsOf(loaded.get(photo.guid), guid)])).toEqual(history.map(() => ['Old photo', [undefined]]));

      // When Jane sends a photo after the load.
      const live = photoAttachment(dir);
      const after = mac.messages.write(jane, { text: `Live${PLACEHOLDER}`, attachments: [live] });
      // Then it is captioned.
      await storedMatching(after.guid, { text: `Live\n[Attachment] ${CAPTION}` }, after.writtenAtMs);
      expect(captioner?.runs()).toHaveLength(1);

      // When the owner rebuilds the cloud copy.
      await chooseRebuildInAlert(app, alerts);
      // Then once the reload is done, the live photo (now in the reload's backlog) is stored again with no caption, and
      // no captioner ran for the reload.
      await storedMatching(after.guid, { text: 'Live' }, Date.now(), { budgetMs: UP_TO_DATE_WAIT_MS });
      await waitForUpToDate(app, UP_TO_DATE_WAIT_MS);
      expect(captionsOf((await cloudCopy('messages')).get(after.guid), live.guid)).toEqual([undefined]);
      expect(captioner?.runs()).toHaveLength(1);

      // When Jane sends a photo after the rebuild.
      const later = mac.messages.write(jane, { text: `Later${PLACEHOLDER}`, attachments: [photoAttachment(dir)] });
      // Then it is captioned.
      await storedMatching(later.guid, { text: `Later\n[Attachment] ${CAPTION}` }, later.writtenAtMs, { budgetMs: SYNC_BUDGET_MS });
      expect(captioner?.runs()).toHaveLength(2);
    },
    {},
    {},
    // Given the owner saved a custom command, and the Mac's Messages database holds three photos before the first link.
    (mac, jane, { app }) => {
      const dir = dirname(mac.appOptions.messageSync.userDataDir);
      captioner = fixtureCaptioner(dir, { caption: CAPTION });
      chooseCaptioning(app, customCommand(captioner.command));
      for (let index = 0; index < 3; index++) {
        const attachment = photoAttachment(dir);
        history.push({ photo: mac.messages.write(jane, { text: `Old photo${PLACEHOLDER}`, attachments: [attachment] }), guid: attachment.guid });
      }
    },
  );
});

/** The captions a stored message's attachment with this ID holds (undefined for none). */
function captionsOf(document: Record<string, unknown> | undefined, guid: string): (string | undefined)[] {
  const attachments = (document?.['attachments'] as { guid: string; caption?: string }[] | undefined) ?? [];
  return attachments.filter((attachment) => attachment.guid === guid).map(({ caption }) => caption);
}

/** Every process the captioner's runs started is gone (it and its child, killed at the wait's end). */
async function expectAllGone(captioner: FixtureCaptioner): Promise<void> {
  const pids = captioner.processIds();
  expect(pids.length).toBeGreaterThanOrEqual(2);
  await vi.waitFor(() => expect(pids.filter((pid) => !processGone(pid))).toEqual([]), { timeout: SYNC_BUDGET_MS, interval: 100 });
}
