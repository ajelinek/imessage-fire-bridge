---
feature: edits-unsends-reactions-and-receipts
fid: F006
status: implementing
---

# Edits, Unsends, Reactions and Receipts (F006) — High-Level Design

## 1. Feature Overview

When a text that is already in the owner's cloud copy changes on the Mac, the copy changes with it, within seconds. That covers an edit, an unsend, a tapback added or taken back, and the delivered and read times. No new message documents appear. An inline reply also records which message it answers. F005 stores each message once and never revisits it. F006 adds the update path, so read tools (F009–F011) show what the conversation looks like now.

### In Scope

- **Edits**: A stored message that is edited on any of the owner's devices shows its new text and when it was edited, and is flagged again if the new text holds a one-time code. Only the latest text is kept.
- **Unsends**: A stored message that is unsent keeps its document, its place in the thread and everything else about it, but loses its text and records when it was unsent.
- **Reactions**: Tapbacks (all six classic kinds plus emoji tapbacks) show on the message they react to, one per person. A person's later tapback replaces their earlier one, and taking it back removes it. Tapbacks still never become messages of their own (D03).
- **Delivered and read times**: A stored message's delivered and read times update when Messages records them, including receipts that arrive after the message first synced or while the Mac was asleep.
- **Inline-reply links**: A new message that is an inline reply records which message it answers.
- **No stall, same pipe (decided, Q1)**: The Mac trims or leaves out values the bridge would refuse (an unusable sender handle, over-long names, too many chat participants) before sending, so one bad row no longer stops sync. Each is counted in the logs, and the limits are in Key Constraints. All of this runs through F005's sync loop and call, extended rather than duplicated, with the same guarantees: ordering, catch-up, no deletes, no logged content and no read widening.

### Out of Scope

- **Edit history**: Earlier versions of an edited message are not stored. Neither is the original text of an unsent one.
- **A "changed since" feed or any read tool**: D10 defers the changes feed. Reading threads, reactions and receipts is F009–F011. F006 adds no read access and no endpoint that returns stored content.
- **Changes to messages not in the cloud copy**: An edit, receipt or tapback whose target was never synced (from before the first link, or a skipped row) is dropped. No partial document is created. Loading those messages, with their current state, is F007.
- **A tapback stored before its target**: A tapback is written after its target, so the target nearly always has a lower `ROWID` and is stored in the same or an earlier chunk. A tapback whose target is not yet stored when its chunk is sent (for example, odd iCloud backfill ordering) is dropped and counted, and the watermark passes it. A rebuild (F007) restores it. This is an accepted limit.
- **Send failures after insert**: Later changes to `message.error` are not tracked. Send confirmation reads `chat.db` directly (D03 sending notes, F012/F013).
- **Other associated rows**: Stickers, polls, app balloons and any `associated_message_type` outside 2000–2006 and 3000–3006 are still skipped. So are `date_played`, scheduled-message state and `date_updated`.
- **Part-level reactions**: A tapback on one part of a multi-part message (`p:1/…`) is stored on the message as a whole, which matches D03's shape.
- **Messages deleted on the Mac**: Sync still never deletes (F005, D03). A deleted message stays until a rebuild (F007).
- **Closing A4, the shared handle normalizer, menu changes**: These are unchanged from F005 and owned by F009, the `packages/shared` feature, and F023/F024.


---

## 2. Acceptance Criteria

- **Edits and unsends land fast and exactly once**: On the emulator suite with a fixture `chat.db`, a stored message's row is edited (new `date_edited` and body). Within 5 seconds its document has the new text, `editedAt` and a new `updatedAt`. An edit that adds "Your code is 482913" turns `isOtp` true. An unsent row has `text: null` and `retractedAt`, and keeps its `rowid`, `sentAt`, `chatGuid`, `reactions` and `attachments`. Later passes, restarts and replays leave the document as it is (`updatedAt` does not move) until the row changes again.
- **Reactions track the target, in order**: A tapback, and its target in the same call, ends up on the target's document with the right `from` ("me" or the handle), `type`, `emoji` and `at`. A person's second tapback replaces their first. A removal row deletes it. Replaying a chunk of an add followed by a removal gives the same result as running it once, and a reaction that leaves the target's reactions unchanged writes nothing, so `updatedAt` does not move. A tapback whose target is not stored when its chunk is sent (never synced, or, rarely, stored later) creates nothing, is counted as dropped, and the ROWID watermark still passes it, so it never stalls sync.
- **Receipts catch up with no gap**: A `date_delivered` or `date_read` written to a stored row reaches its document within 5 seconds. One written while the app was stopped, the Mac slept or the bridge was down arrives once sync runs again. So does one stamped up to 24 hours before the newest change already confirmed (other devices' clocks and iCloud backfill), including when an earlier call in the same catch-up failed. A receipt stamped in the future by another device's clock does not move the saved cursor past the Mac's current time, so changes made afterwards still arrive. A receipt time that later reads as unset in `chat.db` never clears the stored time.
- **Inline replies link the right message**: A new row with `thread_originator_guid` is stored with that GUID as `replyToGuid`. A row with only `reply_to_guid`, which Messages sets on most rows as the previous-message link, gets `replyToGuid: null`.
- **A row the bridge would refuse no longer stalls sync**: A fixture row with an empty handle, a chat with a 1,001-character name, or a chat with 201 participants is stored (null handle, name cut to 1,000, first 200 participants), the watermark moves past it, and the next message after it syncs within 5 seconds.
- **Nothing leaks, nothing widens**: A run with sentinel edit text, emoji and handles leaves none of them in the app's or the bridge's logs, error responses included. Every sync response carries counts only. The owner-claim session is still denied every read of `messages` and `chats`. A connector token is refused. A new app against an F005 bridge (API version 2) gets F003's "redeploy the bridge" status instead of having its changes silently dropped.

### Key Constraints

- **How changes are found (Mac side)**:
  - **Tapbacks** are new rows, so they ride F005's `ROWID` watermark and chunks unchanged, in order. Today they are skipped; from F006 they are sent as reaction operations. They need no chat link, because the target's document holds the chat.
  - **Edits, unsends and receipts** change existing rows and create none. Each pass also reads the message rows (`item_type = 0`, `associated_message_type = 0`, `ROWID` at or below the watermark) where any of `date_edited`, `date_retracted`, `date_delivered` or `date_read` is later than a **change cursor** minus a 24-hour overlap.
    - The change cursor is the newest change time the bridge has confirmed. It is kept in F005's watermark file next to `rowid` and saved with it by the same tmp+rename write. With no saved cursor (first run, or a file from F005), the cursor starts at `chat.db`'s newest change time, which matches F005's starting rule. The first pass still replays the 24-hour overlap below that starting cursor: stored targets get their current state, and unstored ones are dropped and counted.
    - **Order and cursor movement**: Change rows are read and sent in ascending change-time order (ties by `ROWID`), after the new-row and tapback chunks. The cursor moves only to the newest change time of a confirmed call whose earlier calls in that scan were all confirmed. A failed call or a quit between calls therefore never lifts the cursor past a change that is still pending, and the retry rescans it.
    - **Never ahead of the Mac's clock**: The cursor, saved or starting, never goes above the Mac's current time. A change stamped in the future (another device's fast clock) is still sent, but does not raise the cursor beyond now, so later real changes are not skipped.
    - The overlap catches receipts stamped by another device's clock or backfilled late. The owner's `chat.db` has read and delivered times earlier than the message's own `date`.
    - An in-memory map of the change state last confirmed per GUID suppresses re-sending rows already confirmed inside the overlap. After a restart the overlap replays once, and the bridge writes nothing for unchanged values.
    - The scan is local and cheap: about 16 ms over the owner's roughly 25,000 rows, with no index on those columns. The bridge is called only when something changed.
    - Rows above the watermark are not scanned for changes. They are inserted with their current state.
  - **No new trigger**: F005's watches on `chat.db` and `chat.db-wal`, its safety poll and its wake trigger already fire on these writes.
- **What each change means (from the owner's `chat.db`, schema and aggregate counts only, read-only)**:
  - **Edit**: `date_edited > 0` while the row still has a body. The new text comes from F005's one text rule (`text`, else decoded `attributedBody`). A partial unsend that leaves a body counts as an edit.
  - **Unsend**: `date_retracted > 0`, or `date_edited > 0` with both `text` and `attributedBody` empty. On this macOS, `date_retracted` is never set: unsent rows have `date_edited`, no body, and a retracted-parts entry in `message_summary_info`. `retractedAt` is `date_retracted` when set, else `date_edited`.
  - **Reaction**: `associated_message_type` 2000–2006 adds love, like, dislike, laugh, emphasize, question or emoji. The emoji comes from `associated_message_emoji`. 3000–3006 removes the matching type. The target GUID is `associated_message_guid` with any `p:<n>/` or `bp:` prefix removed; bare GUIDs also occur. `from` is "me" for `is_from_me`, else the stored handle. `at` is the tapback row's `date`.
  - **Inline reply**: `thread_originator_guid`, which is indexed in `chat.db`. `reply_to_guid` is not an inline-reply link.
  - **Inserts carry the full current state**: A message first read after it was already edited, unsent or receipted is stored that way.
- **What the bridge writes (extend, don't fork)**:
  - `sync.pushMessages` gains optional `reactions` and `updates` arrays. A call needs at least one item of any kind. The F005 cap of 200 items and 1 MiB per call applies to all items together, and one batched write stays all or nothing, within 400 writes.
  - **Updates and reactions only touch stored messages**: The bridge reads their targets in the call's existing single `getAll` and never creates a document from them.
  - **Updates are merge writes of only F006's fields**: `text`, `isOtp`, `editedAt`, `retractedAt`, `deliveredAt`, `readAt` and `updatedAt`. This is narrower than D03's "rewritten in full", so F008's `attachments` and the `reactions` array survive. A write happens only when a value differs from what is stored. A receipt time is never cleared.
  - **Reactions are folded into the target's document**: One entry per sender. An add replaces that sender's entry, and a removal deletes it when the type (and emoji) matches. Every message document gets at most one write per call. A target created in the same call gets its reactions in the create, and an update and reactions on the same message are folded into one write. A reaction operation that leaves the target's reactions unchanged writes nothing, so a replayed chunk does not move `updatedAt`. A message actually written by F006 moves `updatedAt`. Chats are not rewritten for an update or a reaction.
  - **New message fields**: `editedAt`, `retractedAt` and `replyToGuid` are added to the insert schema. `schemaVersion` stays 1: the fields are optional and were already in D03.
  - **Responses are counts only** (`stored`, `updated`, `reacted`, `dropped`), kept per kind because they are useful diagnostics. No stored value ever goes back to the caller, but the counts do tell `dropped` (target not stored) from `updated`, and a write-only-when-different count shows whether a sent value equals the stored one. That is a small existence and equality signal for a base-URL token holder, named in the A4 note below, and is not a stored value.
  - **A4 now also covers changes**: An owner-approved base-URL token could now also overwrite text on stored messages, not only add forged ones. This sits inside F005's decision on A4 (owner F009, closed before message tools reach connectors). F006 adds no restriction, and the D04 §6 entry should note it, including the existence and equality signal in the response counts.
  - **`API_VERSION` 2 → 3**: An F005 bridge's zod schema would strip the new fields and confirm the call. The app would then move its cursors past changes that were never stored. Bumping the version turns that case into F003's mismatch status.
- **Validation**: The Mac applies the bridge's limits to every new field before it sends: emoji length, GUID shape, and text through F005's withheld-text rule. A value that would be refused is dropped or withheld and counted, so an F006 item never stalls sync with a 400. The same pre-check covers F005's insert limits (Q1): an empty or over-320-character handle becomes null, any name over 1,000 characters is cut to 1,000, and participants beyond 200 are dropped, each counted in the log line.
- **Logs**: Counts only (`updates=<n> reactions=<n> dropped=<n>`), `ROWID` ranges and error classes. Never edit text, emoji, handles, names or GUIDs. Count lines are logged once per confirmed call, not on each retry of the chunk. F006 moves F005's skipped, unlinked and withheld lines to the same point, because it reworks that chunk code anyway.
- **Cost**: One read per update or reaction target, inside the existing `getAll`, and at most one write each. A sent text costs two updates (delivered, read), and a received one about one. That is a few hundred extra operations a day, far inside the $5 target. A restart replays at most 24 hours of changes as reads, with no writes.
- **Tests**: Every test runs on the emulator suite and Vitest. The fixture `chat.db` gains `date_edited`, `date_retracted`, `associated_message_guid`, `associated_message_emoji` and `thread_originator_guid`, set to the shapes above. Tests never open the real `chat.db` and never send a message. Manual check (owner, optional, read-only on the Mac): an edit, an unsend, a tapback and a read receipt on a test conversation each show up on the production document within seconds.
- **Docs pass (planned F006 work, not done in this design)**:
  - D02 §5: mark "`chat.db` change detection" and "Decoder port" settled, by F005 and this design.
  - D04: change `router.ts`, "not built yet: F005, F012", to built, and add the A4 note above, including the existence and equality signal (dropped vs updated vs unchanged) in the response counts.
  - D03 `messages`: `replyToGuid` comes from `thread_originator_guid`. Updates are merges of F006's fields. Unsends are detected through `date_edited` with no body. There is one reaction per sender. Chats are not rewritten for an update or a reaction (this amends D03's note that a chat is rewritten when one of its messages is written).
  - `spike/FINDINGS.md`: fill the five `mac` change-column rows from the evidence above and the manual check.

---

## 3. User Journey

- **The owner's Mac app is linked (F003) and their messages are syncing (F005). A friend loves one of the owner's texts**
  - Messages writes a tapback row (type 2000) to `chat.db`. The watch fires, and the next pass reads the row after the watermark.
  - The pass sends it as a reaction to the target GUID, with `from` set to the friend's handle. The bridge reads the target and adds `{ from, type: "love", at }` to its `reactions`, and the watermark advances.

- **The friend reads the owner's next text, and the owner fixes a typo in it from their phone**
  - Messages sets `date_read`, and then `date_edited` with the new body, on the existing row. The pass's change scan finds the row above the change cursor.
  - The pass sends one update with the new text, the recomputed `isOtp`, `editedAt` and `readAt`. The bridge merges only the fields that differ, and `updatedAt` moves.
  - The app saves the newer change cursor. Neither log carries the text.

- **The owner unsends a message sent to the wrong chat**
  - The row loses its body and gets `date_edited`. The pass sends it as an unsend.
  - The cloud copy keeps the message in place with `text: null` and `retractedAt`.

- **The friend replies inline to an older message, then takes the love back**
  - The reply syncs as a new message (F005's path) with `replyToGuid` set to the answered message's GUID.
  - The removal row (type 3000) removes the friend's entry from the target's `reactions`.

- **The Mac sleeps, and receipts and edits pile up**
  - On wake, the pass sends new rows and tapbacks in `ROWID` order, then every change later than the cursor less the overlap. The cloud copy matches the Mac again, with no new message documents.

---

## 4. Resolved Assumptions and Open Questions

### Resolved Assumptions (headless run, evidence-backed)

- **Change detection**: The design uses a change cursor with a 24-hour overlap, not a rescan of recent `ROWID`s or a full fingerprint snapshot.
  - A recent-row rescan would miss late receipts on older messages.
  - A full snapshot grows with history.
  - The local scan is measured at about 16 ms.
  - A receipt skewed by more than 24 hours waits for a rebuild (F007). This is an accepted limit.
- **Unsend detection**: The rule is "`date_edited` with no body". D03 assumed `date_retracted` would be set, but on the owner's Mac it is set on no rows, while every unsent-shaped row has `date_edited`, no body, and a retracted-parts marker. Only the schema and aggregate counts were read. No message content was read.
- **Inline replies use `thread_originator_guid`, not `reply_to_guid`**: Messages sets `reply_to_guid` on about 70% of rows, and `thread_originator_guid` on about 150.
- **One reaction per sender, at message level**: This matches Messages' one-tapback-per-person rule and D03's shape. Part-level reactions collapse to the message.
- **`isOtp` is recomputed on edit, not kept as it was**: The old text is gone from the cloud copy, and an edit that adds a code must be flagged so nothing is ever stored unflagged.
- **Log-line consolidation**: Count lines are logged once per confirmed call, including F005's three existing lines. This is in scope because F006 reworks that code and adds lines of the same kind. It changes no behavior.

### Decided Questions

- **Q1: Should F006 also stop F005's 400-refused rows from stalling sync?** Decided (A), by decider consult d6 (3-0, high confidence): fix them in F006. One refused row stops all sync permanently, which would also break F006's own 5-second criteria, and F006 already reworks that chunk path and adds the same drop-or-withhold-and-count pre-check for its own fields. The Mac checks the bridge's insert limits before sending: an empty or over-320-character handle is stored as null, a chat display name, sender name or participant name over 1,000 characters is cut to 1,000, and a chat keeps its first 200 participants. Each is logged as a count, never content. Option (B), leaving it for F023/F024, was rejected because those features only show the error and do not prevent the stall.
