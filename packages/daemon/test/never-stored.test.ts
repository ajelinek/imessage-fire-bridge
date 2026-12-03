// F006 TSM007, a change to a text that is not in the cloud copy creates nothing: an edit, an unsend, a read time or a
// love from the Mac on a text that synced and that the test then deleted from the cloud copy as an administrator
// (F007, Q-S1 A: a text written before the first link is now loaded, so it no longer stands in for one not in the
// cloud copy), made in one transaction with the same change on a stored text, lands on the stored text alone; the
// app's log counts the call's updates or reactions and 1 dropped, the stand-in's recorded answers count 1 dropped, a
// restart leaves the cloud copy as it was, and the next text still arrives (TS024). The Mac is a fixture
// (sync-call-record's TSM004 setup, with the safety poll lengthened beyond the scenario, the stand-in recording each
// sync call and its answer); the cloud copy is read as an administrator.
import { expect, test, vi } from 'vitest';
import {
  cloudCopy,
  deleteFromCloudCopy,
  fieldsOf,
  JANE,
  LOG_WAIT_MS,
  storedMatching,
  syncedWithinBudget,
  type SyncedDocument,
  type WrittenMessage,
} from './support.js';
import {
  answeredChangeCalls,
  answeredCounts,
  carriesChanges,
  pushedLines,
  stopAndStart,
  tenSecondsAfterLinked,
  total,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
} from './sync-call-record.js';

// Linking, the change within its budget, the restart, the wait after it and the text after it, with room to spare.
const TEST_TIMEOUT_MS = 60_000;
const NOT_IN_THE_COPY = 'Not in the copy';
const STORED = 'Stored';

/** "Not in the copy" (deleted from the cloud copy) and "Stored" (in the cloud copy), as written. */
type Texts = { notInTheCopy: WrittenMessage; stored: WrittenMessage };
/**
 * One row of @TS024's examples: the kind of change (with its article); the change, made to both texts in one
 * transaction, giving back the fields "Stored" has in the cloud copy after it; and what the app's log counts for the
 * calls that carried it.
 */
type Change = { a: string; kind: string; change: (setup: RecordedLinkedApp, texts: Texts) => SyncedDocument; counted: 'updates' | 'reactions' };

// @TS024's Examples.
const CHANGES: Change[] = [
  {
    a: 'an',
    kind: 'edit',
    change: ({ mac }, { notInTheCopy, stored }) => {
      mac.messages.edit(notInTheCopy, { text: `${NOT_IN_THE_COPY} (edited)` });
      const editedAtMs = mac.messages.edit(stored, { text: `${STORED} (edited)` });
      return { text: `${STORED} (edited)`, editedAt: new Date(editedAtMs) };
    },
    counted: 'updates',
  },
  {
    a: 'an',
    kind: 'unsend',
    change: ({ mac }, { notInTheCopy, stored }) => {
      mac.messages.unsend(notInTheCopy);
      return { text: null, retractedAt: new Date(mac.messages.unsend(stored)) };
    },
    counted: 'updates',
  },
  {
    a: 'a',
    kind: 'read time',
    change: ({ mac }, { notInTheCopy, stored }) => {
      mac.messages.markReceipt(notInTheCopy, 'read');
      return { readAt: new Date(mac.messages.markReceipt(stored, 'read')) };
    },
    counted: 'updates',
  },
  {
    a: 'a',
    kind: 'tapback',
    change: ({ mac, jane }, { notInTheCopy, stored }) => {
      mac.messages.tapback(jane, JANE, notInTheCopy, { quoting: NOT_IN_THE_COPY, fromMe: true });
      const love = mac.messages.tapback(jane, JANE, stored, { quoting: STORED, fromMe: true });
      return { reactions: [{ from: 'me', type: 'love', at: new Date(love.sentAtMs) }] };
    },
    counted: 'reactions',
  },
];

/** The dropped counts in the answers the stand-in recorded for these sync calls, in total. */
function answeredDropped(calls: SyncCall[]): number {
  return total(calls.map(answeredCounts), 'dropped');
}

test.each(CHANGES)(
  '$a $kind on a text that is not in the cloud copy is counted as dropped and creates nothing, while the same change on a stored text in that pass lands, and sync carries on @TS024 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ change, counted }) => {
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And the app is linked as the owner.
    await withRecordedLinkedApp(
      async (setup) => {
        const { mac, jane, syncCalls, launched } = setup;
        // And "+15551234567" texted the owner "Not in the copy", which synced and which the test then deleted from the
        // cloud copy as an administrator, so it is not in the cloud copy.
        const notInTheCopy = mac.messages.write(jane, { text: NOT_IN_THE_COPY });
        await syncedWithinBudget('messages', notInTheCopy.guid, notInTheCopy.writtenAtMs);
        await deleteFromCloudCopy('messages', notInTheCopy.guid);
        // And "+15551234567" texted the owner "Stored", which is in the cloud copy.
        const stored = mac.messages.write(jane, { text: STORED });
        const { document: before } = await syncedWithinBudget('messages', stored.guid, stored.writtenAtMs);
        const texts = { notInTheCopy, stored };
        const callsBefore = syncCalls.calls.length;
        const logsBefore = launched.logs.length;

        // When, in one transaction, <change>, so the app's watch sees both changes in one sync pass.
        const changedAtMs = Date.now();
        const result = mac.messages.transaction(() => change(setup, texts));
        // Then within 5 seconds "Stored" in the cloud copy has <result> and a new updatedAt.
        const changed = await storedMatching(stored.guid, result, changedAtMs, { before });
        expect(fieldsOf(changed, Object.keys(result))).toEqual(result);
        // And the cloud copy holds no message for "Not in the copy", and holds exactly 1 message.
        expect([...(await cloudCopy('messages')).keys()]).toEqual([stored.guid]);

        // And the app's log holds, for the calls that carried them, lines counting, in total, <counted> and 1 dropped,
        // each logged once.
        const changeLines = await vi.waitFor(
          () => {
            const counts = pushedLines(launched.logs.slice(logsBefore)).map((line) => line.counts).filter(carriesChanges);
            expect([total(counts, counted), total(counts, 'dropped')]).toEqual([2, 1]);
            return counts;
          },
          { timeout: LOG_WAIT_MS },
        );
        const changeCalls = answeredChangeCalls(syncCalls.calls.slice(callsBefore));
        expect(changeLines).toHaveLength(changeCalls.length);
        // And the answers to those calls, as the test stand-in records them, count 1 dropped in total.
        expect(answeredDropped(changeCalls)).toBe(1);

        // When the app is restarted.
        await stopAndStart(setup, {
          whilePaused: () => Promise.resolve(),
          resumed: async (_resumedAtMs, restarted) => {
            // Then 10 seconds after the menu shows "Linked" again, the cloud copy still holds no message for "Not in the
            // copy", and "Stored" has the same updatedAt as after its change.
            await tenSecondsAfterLinked(restarted);
            const messages = await cloudCopy('messages');
            expect([...messages.keys()]).toEqual([stored.guid]);
            expect(messages.get(stored.guid)?.['updatedAt']).toEqual(changed['updatedAt']);

            // When "+15551234567" texts the owner "After the link".
            const after = mac.messages.write(jane, { text: 'After the link' });
            // Then within 5 seconds the cloud copy holds "After the link", and the cloud copy holds exactly 2 messages.
            await syncedWithinBudget('messages', after.guid, after.writtenAtMs);
            expect([...(await cloudCopy('messages')).keys()].sort()).toEqual([stored.guid, after.guid].sort());
          },
        });
      },
    );
  },
);
