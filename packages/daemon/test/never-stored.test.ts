// F006 TSM007, a change to a text that was never stored creates nothing: an edit, an unsend, a read time or a love from
// the Mac on a text written before the app was first linked (so F005's first watermark is above it and it is not in the
// cloud copy), made in one transaction with the same change on a stored text, lands on the stored text alone; the app's
// log counts the call's updates or reactions and 1 dropped, the stand-in's recorded answers count 1 dropped, a restart
// leaves the cloud copy as it was, and the next text still arrives (TS024). The Mac is a fixture (sync-call-record's
// TSM004 setup, with the safety poll lengthened beyond the scenario, the stand-in recording each sync call and its
// answer); the cloud copy is read as an administrator.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import {
  cloudCopy,
  fieldsOf,
  JANE,
  LOG_WAIT_MS,
  storedMatching,
  syncedWithinBudget,
  waitForMenuLines,
  type LaunchedApp,
  type SyncedDocument,
  type WrittenMessage,
} from './support.js';
import {
  carriedCounts,
  carriesChanges,
  pushedLines,
  stopAndStart,
  total,
  withRecordedLinkedApp,
  type RecordedLinkedApp,
  type SyncCall,
} from './sync-call-record.js';

// Linking, the change within its budget, the restart, the wait after it and the text after it, with room to spare.
const TEST_TIMEOUT_MS = 60_000;
// How long after the restarted app shows "Linked" the test checks the cloud copy is as it was.
const AFTER_LINKED_MS = 10_000;
const ANSWERED_STATUS = 200;
const BEFORE_THE_LINK = 'Before the link';
const STORED = 'Stored';

/** "Before the link" (never stored) and "Stored" (in the cloud copy), as written. */
type Texts = { beforeTheLink: WrittenMessage; stored: WrittenMessage };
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
    change: ({ mac }, { beforeTheLink, stored }) => {
      mac.messages.edit(beforeTheLink, { text: `${BEFORE_THE_LINK} (edited)` });
      const editedAtMs = mac.messages.edit(stored, { text: `${STORED} (edited)` });
      return { text: `${STORED} (edited)`, editedAt: new Date(editedAtMs) };
    },
    counted: 'updates',
  },
  {
    a: 'an',
    kind: 'unsend',
    change: ({ mac }, { beforeTheLink, stored }) => {
      mac.messages.unsend(beforeTheLink);
      return { text: null, retractedAt: new Date(mac.messages.unsend(stored)) };
    },
    counted: 'updates',
  },
  {
    a: 'a',
    kind: 'read time',
    change: ({ mac }, { beforeTheLink, stored }) => {
      mac.messages.markReceipt(beforeTheLink, 'read');
      return { readAt: new Date(mac.messages.markReceipt(stored, 'read')) };
    },
    counted: 'updates',
  },
  {
    a: 'a',
    kind: 'tapback',
    change: ({ mac, jane }, { beforeTheLink, stored }) => {
      mac.messages.tapback(jane, JANE, beforeTheLink, { quoting: BEFORE_THE_LINK, fromMe: true });
      const love = mac.messages.tapback(jane, JANE, stored, { quoting: STORED, fromMe: true });
      return { reactions: [{ from: 'me', type: 'love', at: new Date(love.sentAtMs) }] };
    },
    counted: 'reactions',
  },
];

/** The dropped counts in the answers the stand-in recorded for these sync calls, in total. */
function answeredDropped(calls: SyncCall[]): number {
  // The app's tRPC client gets the procedure's result in the envelope { result: { data } }.
  return total(
    calls.map(({ answer }) => (JSON.parse(answer ?? '{}') as { result?: { data?: Record<string, number> } }).result?.data ?? {}),
    'dropped',
  );
}

test.each(CHANGES)(
  '$a $kind on a text that was never stored is counted as dropped and creates nothing, while the same change on a stored text in that pass lands, and sync carries on @TS024 @errorPath',
  { timeout: TEST_TIMEOUT_MS },
  async ({ change, counted }) => {
    let beforeTheLink: WrittenMessage | undefined;
    // Given the bridge is running on the emulator suite behind its public address.
    // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
    // And "+15551234567" texted the owner "Before the link" before the app was first linked, so it is not in the cloud
    // copy.
    // And the app is linked as the owner.
    await withRecordedLinkedApp(
      async (setup) => {
        const { mac, jane, syncCalls, launched } = setup;
        // And "+15551234567" texted the owner "Stored", which is in the cloud copy.
        const stored = mac.messages.write(jane, { text: STORED });
        const { document: before } = await syncedWithinBudget('messages', stored.guid, stored.writtenAtMs);
        const texts = { beforeTheLink: beforeTheLink as WrittenMessage, stored };
        const callsBefore = syncCalls.calls.length;
        const logsBefore = launched.logs.length;

        // When, in one transaction, <change>, so the app's watch sees both changes in one sync pass.
        const changedAtMs = Date.now();
        const result = mac.messages.transaction(() => change(setup, texts));
        // Then within 5 seconds "Stored" in the cloud copy has <result> and a new updatedAt.
        const changed = await storedMatching(stored.guid, result, changedAtMs, { before });
        expect(fieldsOf(changed, Object.keys(result))).toEqual(result);
        // And the cloud copy holds no message for "Before the link", and holds exactly 1 message.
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
        const changeCalls = syncCalls.calls.slice(callsBefore).filter((call) => call.status === ANSWERED_STATUS && carriesChanges(carriedCounts(call)));
        expect(changeLines).toHaveLength(changeCalls.length);
        // And the answers to those calls, as the test stand-in records them, count 1 dropped in total.
        expect(answeredDropped(changeCalls)).toBe(1);

        // When the app is restarted.
        await stopAndStart(setup, {
          whilePaused: () => Promise.resolve(),
          resumed: async (_resumedAtMs, restarted) => {
            // Then 10 seconds after the menu shows "Linked" again, the cloud copy still holds no message for "Before the
            // link", and "Stored" has the same updatedAt as after its change.
            await waitForMenuLines((restarted as LaunchedApp).app, ['Linked']);
            await delay(AFTER_LINKED_MS);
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
      {},
      {},
      (mac, jane) => {
        beforeTheLink = mac.messages.write(jane, { text: BEFORE_THE_LINK });
      },
    );
  },
);
