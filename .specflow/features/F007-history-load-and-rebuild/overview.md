---
feature: history-load-and-rebuild
fid: F007
status: implementing
---

# History Load and Rebuild (F007) — High-Level Design

## 1. Feature Overview

The first time the Mac app syncs to a bridge, it sends the owner's whole message history to the cloud copy, not only new texts, and the menu bar shows how far it has got. The owner can also rebuild the copy, from the menu bar or on a schedule set there. A rebuild deletes every message and chat in the cloud and loads a fresh copy from the Mac. It removes what live sync never deletes: messages deleted on the Mac, stale names, dropped tapbacks, and anything a non-Mac client wrote. If the Mac's history moves backwards, for example after a restore or on a new Mac, the app asks the owner to rebuild.

### In Scope

- **First-run history load**: When sync starts for a bridge with no saved position, it starts at the beginning of `chat.db` instead of at its newest row (F005's rule). It sends every existing message, chat and tapback through F005/F006's sync loop and call, in `ROWID` order, under the same 200-item and 1 MiB per-call limits. The menu shows the load's progress until it is done. An install that already synced under F005/F006 runs this load once after the update (Q2).
- **Rebuild on demand or on a schedule**: While Linked, the menu offers a rebuild, confirmed in an alert, and a schedule setting (off by default). A rebuild first deletes every document in `messages` and `chats` through a new bridge procedure, then reloads from `ROWID` 0 the same way the first-run load does. The menu shows each phase and its progress. A rebuild survives quitting, sleeping, signing out and crashing: it picks up where it stopped, and the menu says a rebuild is unfinished until it is done, in every state.
- **A rebuild touches only messages and chats**: The bridge's delete procedure can reach only the `messages` and `chats` collections. `outbox` (send requests), `system` (settings and the trusted list), `oauthClients` and `oauthCodes` (connected apps) are never read, written or deleted by it.
- **History that moved backwards prompts a rebuild**: The app checks each pass whether `chat.db` no longer matches its saved position: the highest `ROWID` it has ever issued (the message table's `sqlite_sequence` value) is below the watermark, or the row at the watermark now has a different Messages ID. It also checks whether a fresh install's first-run load finds messages already in the cloud copy. In each case the menu prompts the owner to rebuild, and no message is lost while the prompt waits (Q4).
- **Two carried advisories, where F007 touches them**: Document IDs (`messageGuid`, `chatGuid`, reply and tapback targets) are limited to Firestore's real 1,500-byte limit, counted in UTF-8 bytes on both the Mac and the bridge, instead of 1,500 UTF-16 units. A load reads every old row, so an odd ID is more likely to turn up there. The Messages folder watch is set again on a later pass if it failed at start (Q7).
- **No logged content**: Load, rebuild and detection log lines carry counts, `ROWID` ranges, phases, durations and error classes only. They never carry text, handles, names, chat names or GUIDs.

### Out of Scope

- **Keeping the old copy readable during a rebuild**: The rebuild deletes the copy and then reloads it (D02, "wipe and reload"). Between the two, the copy is empty or partial. There is no shadow copy or swap. Nothing reads `messages` before F009, and the menu shows the rebuild while it runs.
- **Live deletes**: Live sync still never deletes (F005, F006, D03 rule 6). Only an explicit rebuild deletes.
- **A stale-cursor signal for "since" readers**: F011 reports an old cursor as stale after a rebuild. F007 writes no epoch or marker for it, so `system/settings` is never touched (Q6). F011 extends the wipe with what it needs.
- **Closing A4**: F007 does not tell the Mac app apart from other base-URL clients (Q1). F009 still owns A4. The rebuild is the tool F009 uses to clear data that non-Mac clients wrote.
- **Attachments and captions**: F008 has not been built. A rebuild reloads only what F005/F006 sync today.
- **The shared handle normalizer**: Rebuilding older documents into E.164 handles is the job of the feature that adds `packages/shared` (F005 Field rules). A rebuild is how that feature will rewrite them, but F007 adds no normalizer.
- **Menu-wide status and badges**: Last sync time, the sync-error badge and Full Disk Access checks stay with F023/F024. F007 adds only the cloud-copy lines, the rebuild item and schedule submenu, and the moved-backwards prompt. There is no section heading, no "Next rebuild" line, no Dismiss and no pop-up prompt.
- **Cloud-held rebuild schedule and other settings UI**: The schedule is kept on the Mac (Q5). It has no time-of-day choice and nothing more often than weekly. Every other setting is F025.

---

## 2. Acceptance Criteria

- **A first-run load is complete, in order, and resumable**: On the emulator suite, a fixture `chat.db` of 1,000+ rows (messages, system rows, tapbacks and edits) is sent to a bridge with an empty copy. Every real message ends up stored exactly once with its current state (text, edits, unsends, reactions, receipts). It takes more than one call, each within 200 items and 1 MiB. At no point does any reader see a message without every earlier synced message. The app is stopped after a few calls and started again. The load resumes after the last confirmed `ROWID`, with no gap and no duplicate. The menu's percent moves only forward, stays at 99 or below until the load finishes, then shows `Cloud copy up to date`. A row written to `chat.db` during the load is stored in order, right after the backlog, with no gap. Replaying history over a copy that already holds it (an upgrade or catch-up load) never moves a stored chat's `lastMessageAt` backwards. A fixture message with no chat link and a `ROWID` at or below the target is skipped and counted without a 2-minute wait, and a load whose newest row is deleted mid-load still finishes.
- **A rebuild replaces messages and chats and nothing else**: The test seeds `outbox`, `system/settings`, `system/trustedUsers`, `oauthClients` and `oauthCodes`. It also seeds `messages` and `chats` documents that are not in the fixture `chat.db`: one forged message, one message deleted on the Mac, and one chat with a stale name. After a rebuild, `messages` and `chats` hold exactly what a first-run load of the fixture holds, and every seeded document in the other collections is unchanged, field for field. An outbox listener open during the rebuild sees no change. Choosing Cancel in the rebuild alert, or closing it, deletes nothing.
- **A rebuild never leaves a silent half-copy**: The app is quit, or a wipe call fails, after the first wipe call and before the reload ends. The menu shows the rebuild as unfinished, including while signed out or otherwise not Linked, and the Rebuild item stays disabled. On the next start, or the next successful pass, the wipe resumes and the reload runs to completion. A message written to `chat.db` during the wipe is in the final copy. No live push from this Mac runs between two wipe calls. Choosing a schedule never starts a rebuild at once. A scheduled rebuild that falls due while the Mac sleeps, or while it is not linked, runs once on the next linked pass, with no alert. Missed runs are not run more than once.
- **History moving backwards is caught and nothing is lost**: The fixture `chat.db` is replaced with one whose `message` sequence value in `sqlite_sequence` is below the watermark, or whose row at the watermark has a different Messages ID. A message deleted from the newest end of `chat.db` (its highest present `ROWID` falls below the watermark, its sequence value does not) does not trigger the prompt. The menu prompts a rebuild on the next pass. A new message written to the replaced database afterwards still reaches the cloud copy. The prompt survives a restart and clears only when a rebuild starts. A message deleted on the Mac (a missing row at the watermark) does not trigger the prompt. A fresh install whose first-run load finds messages already stored prompts a rebuild once the load ends, also when the app was stopped and resumed mid-load. A call that is retried (after a timeout, or a stop between the bridge's commit and the watermark save) never prompts. An upgrade load (Q2) does not.
- **Limits, refusals and privacy hold**: A fixture GUID longer than 1,500 UTF-8 bytes but not longer than 1,500 UTF-16 units does not stall a load. The Mac drops or withholds it and counts it, as F006's pre-check does. The bridge refuses it with 400 if one is sent directly. A connector token (audience `/mcp`) and an old API version are refused by the wipe procedure, and nothing is deleted. A load and a rebuild run with sentinel bodies, handles and GUIDs leave none of them in the app's or the bridge's logs. Wipe responses carry counts only.

### Key Constraints

- **Reuse the sync loop; one watermark (Q3)**:
  - A load is the existing pass, started from `ROWID` 0. `MessageSync`'s chunking, confirm-then-advance watermark, retry backoff, 60 s call timeout, single flight, sleep hold, tapback folding and F006 pre-check all apply unchanged. The one change is the unlinked-row wait: a row at or below the load's target is not fresh, so it skips the 2-minute chat-link wait and is skipped and counted at once. Rows above the target keep the wait. No second loop and no second push path is added.
  - New texts written during a load wait until the backlog is sent. They are then sent in order. At the owner's roughly 25,000 rows, that is about 125 calls, a few minutes. This keeps F005's ordering guarantee, which F008 and F011 rely on.
  - Messages the bridge already holds are skipped by its create-only insert, so replaying them costs reads, not message writes. Replayed backlog rows (at or below the target) are not taken as confirmed change states, so the change scan after the load still sends the last 24 h of changes to rows the copy already held; older stale state on such rows is left to the 'history already in the copy' prompt and a rebuild. Chats are merge-upserted on every call that carries them, with `lastMessageAt` set from that call's messages only. A replay would therefore rewrite each chat's `syncedAt` and `lastMessageAt` once per call that carries it, and move `lastMessageAt` back to an old time until the load reaches the chat's newest message. To prevent that, the bridge keeps the later `lastMessageAt` when it merges a chat: it reads the call's chats in the same `getAll` as its messages (as the names-unknown path already does) and writes the larger of the stored and the sent value. A load never moves a stored chat's `lastMessageAt` backwards.
  - The change scan (F006) runs after the new rows, as today. Rows still above the watermark are inserted with their current state.
- **The watermark file (extend `message-sync.json`, don't add a second state file)**:
  - It gains the load's start and target `ROWID`s (the target is the highest `ROWID` when a load or rebuild began), the load kind (`fresh`, `upgrade`, `catchup` or `reload`), a saved already-stored flag (set when a first-attempt call of a `fresh` load finds messages already stored), the attempted-up-to `ROWID`, the rebuild phase (`wiping` while deletes are pending, then `reloading`, cleared when the reload finishes), when the last load or rebuild finished, the Messages ID at the watermark for detection, and the `rebuildRecommended` flag. It is written with the same tmp+rename write, and is still keyed by the bridge's base URL.
  - `fresh` means no watermark for this bridge (a file for another base URL is ignored, as `savedWatermark` does today). The kind is saved in the first write of a load, so a resumed load keeps it. A file from F005/F006 has no load kind and no last-finished time, which is how the upgrade case is recognized (Q2). The kind and flag are cleared when the load finishes.
  - The file's reading and writing move out of `sync.ts` into a new history-state module, so they live in one place.
  - The Messages ID stored there is local state on the Mac, like `chat.db` itself, and is never logged.
- **The wipe procedure (bridge)**:
  - One new tRPC mutation, `sync.wipe`, on the existing router. It sits behind the same `appBearer` (base-URL audience, F004 revocation check) and API-version check as `sync.pushMessages` (Q1).
  - Each call deletes up to 400 documents in one batched write: `messages` first, then `chats`. It finds them with a key-only query (`select()` with a limit), which needs no index. It answers `{ deleted, done }`.
  - The Mac repeats the call until `done`, one call at a time, inside the sync loop's single flight. A retried or replayed call is harmless, and each call finishes well inside the 60 s call timeout and the function's 540 s timeout.
  - The procedure names its two collections in code and takes no collection, path or filter from its input.
  - The bridge logs `sync wiped: messages=<n> chats=<n> client=<id>`.
  - `API_VERSION` goes from 3 to 4, so an F006 bridge gives F003's "redeploy the bridge" status instead of an unknown procedure.
- **Rebuild ordering**:
  1. The owner (after confirming) or the schedule asks for a rebuild. A rebuild asked for during a plain load replaces it.
  2. One atomic write saves the phase `wiping`, the watermark 0, the load target, and clears `rebuildRecommended`.
  3. Wipe calls run until `done`.
  4. The phase becomes `reloading` and the load runs from 0. The phase clears when the watermark reaches the target, or when a pass finds no rows after the watermark (the newest rows were deleted during the load), in the same write that records the finish time. The same finish rule ends a first-run, upgrade and catch-up load.
  - Because the watermark is 0 before the first delete, any row stored and then deleted during the wipe is sent again. The confirmed-change map and the unlinked-row waits are cleared with it.
- **Detection signals** (Mac-local, cheap, run each pass; each sets `rebuildRecommended`):
  - **Highest row dropped**: the highest `ROWID` `chat.db` has ever issued is below the watermark. It is read as `SELECT seq FROM sqlite_sequence WHERE name='message'`, not as `MAX(ROWID)`, which falls whenever the newest rows are deleted. The message table uses `AUTOINCREMENT` (as the fixture schema does), so `seq` never goes down on deletes. If the table has no `sqlite_sequence` row, the signal is not raised. The watermark moves to 0 and a catch-up load runs (Q4).
  - **Row replaced**: The row at the watermark `ROWID` exists and has a different Messages ID from the one saved. Handled the same way.
  - **History already in the copy**: A first-run load that began with no watermark for this bridge ends with the bridge's `stored` counts showing that some messages were already in the copy. Only a call on its first attempt counts: the app saves an attempted-up-to `ROWID` before it sends a call, and a call whose range is at or below it is a retry and is not judged (a retry of a call the bridge already committed returns `stored` below `sent`). The upgrade load and a rebuild's reload are not checked.
  - A missing row at the watermark is not a signal, because the owner may have deleted that message.
  - The flag is saved because the watermark reset would otherwise lose the signal. It clears only in the write that saves `wiping`.
- **Delete authority (Q1)**: The wipe uses the same gate as every other Mac-app call. F004's "Mac-app-only" calls are also gated only by the base-URL audience, because no reliable Mac-app identity exists yet. This widens accepted risk A4 to deletes: any owner-approved base-URL client could empty the cloud copy. That is a denial of service, not data loss, because the copy is derived from `chat.db` and a rebuild restores it. It is smaller than the forged-write and overwrite risk A4 already accepts. D04 §6's A4 entry is updated to cover deletes. When F009 adds Mac-app client identity, `sync.wipe` is the first call it restricts, along with `sync.pushMessages` and F004's Mac-app-only calls.
- **Rebuild schedule (Q5, Q10)**:
  - The choice (Off, Weekly or Monthly) and `scheduleSince` are kept on the Mac in the app's `userData`, apart from the per-bridge watermark file. The Mac is the only reader and runs it. D03's `settings.rebuildSchedule` is not used, so the bridge gets no new settings procedure and the Security Rules stay unchanged.
  - Switching from Off to Weekly or Monthly saves `scheduleSince` as now. Switching between Weekly and Monthly keeps it. Weekly is a fixed 7 days and Monthly a fixed 30 days (decided 2026-12-02).
  - A rebuild is due once the later of the last finished load or rebuild and `scheduleSince`, plus the interval, has passed. The check runs on each pass and on a timer, only while Linked, and never shows an alert.
- **Menu (Q8–Q11)**: The Linked menu reads `Linked` / `Bridge: <host>` / separator / the cloud-copy line (disabled) / the prompt line (only while flagged) / `Rebuild Cloud Copy…` / `Rebuild Schedule ▸` / the Connected Apps section / separator / Quit. The cloud-copy lines are left out until the history state is known.
  - **Cloud-copy line**, by precedence (saved rebuild phase, then load, then done):
    - `Rebuilding: removing old copy…` until the first wipe call is confirmed, then `Rebuilding: removing old copy… 3,200 removed` (the documents deleted in this run of the wipe, formatted with `Intl.NumberFormat`).
    - `Rebuilding: reloading… 42%`.
    - `Rebuild unfinished: resuming…` when a saved phase was found and no call has been confirmed since start or resume, or the last wipe or push call failed and waits to retry.
    - `Loading history… 42%` for the first-run load, the upgrade load and a catch-up load. An interrupted load just resumes at its last percent.
    - `Cloud copy up to date` when idle.
  - **Percent**: `floor((watermark − loadStart) / (target − loadStart) × 100)`, clamped to 0–99 until the load finishes. A target equal to the start means done.
  - **Prompt line**: `Messages on this Mac changed. Rebuild recommended.` while `rebuildRecommended` is set. The icon is the attention variant and the tooltip is `iMessage Fire Bridge: Linked, rebuild recommended`. Otherwise the icon and tooltip are unchanged.
  - **Rebuild item**: enabled when idle and during a plain load (so it can answer the prompt during a catch-up load). Disabled while a rebuild runs or is unfinished.
  - **Rebuild alert**: type `warning`, message `Rebuild the cloud copy?`, detail `Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed.`, buttons `['Cancel','Rebuild']`, defaultId 0, cancelId 0. Only button 1 starts a rebuild. If the menu is no longer Linked, or a rebuild started while the alert was open, nothing happens. F004's revoke alert keeps its own order and type `none`. `ConfirmAlert.type` widens to `'none' | 'warning'`.
  - **One alert at a time**: The one-alert gate (`openAlert`, `showAlert`, `showAlertWhenClosed`, `showOpenAlert`) is lifted out of `ConnectedAppsSection` into a shared helper used by both the revoke and rebuild alerts. A click while another alert is open is ignored.
  - **Schedule submenu**: radio items `Off` (default), `Weekly`, `Monthly`. Saved immediately, with no alert or ellipsis. Enabled during loads and rebuilds.
  - **Outside Linked**: while a rebuild is unfinished, the menu shows `Rebuild unfinished: resumes when linked` after that state's action item, before the separator. That state keeps its own icon and tooltip, and the other cloud-copy items are not shown.
  - The open menu is not updated live. The core republishes only when a cloud-copy line's text changes.
- **Cost**: A rebuild costs about one key read and one delete per document, then F005's per-call reads plus one create per message. Keeping the later `lastMessageAt` adds one chat read per chat in each call, a few more reads per call, in the same `getAll`. At about 25,000 messages that is well under 100,000 operations, a few cents. At D02's upper bound of 10⁶ messages, one rebuild costs on the order of the $5 budget. That is why the schedule is off by default and offers no interval shorter than weekly (Q10).
- **Code placement**: `app.ts` is at about 497 of its 500 non-comment lines, and `sync.ts` is at 441. New daemon logic therefore goes in new modules: a history-state module (the watermark file, load and rebuild phase, detection and the wipe loop) called by `sync.ts`, a rebuild schedule module, a cloud-copy menu section module beside `connected-apps-section.ts`, and the shared one-alert helper. `menu.ts` gains a pure `cloudCopyItems(view, intents)` builder beside `sectionItems`, and `MenuIntents` gains `rebuild()` and `setRebuildSchedule(choice)`. `app.ts` gains only wiring.
- **Folder watch re-arm (Q7)**: A pass re-arms the Messages folder watch only when it is not in the watchers map, reusing `attempt()`. The re-armed folder watch brings back the per-file watches. Badges and permission checks stay with F023/F024.
- **Byte-counted IDs**: `MAX_DOCUMENT_ID_LENGTH` stays 1,500, measured in UTF-8 bytes by one shared helper in `api-contract.ts`. The zod `documentId` refinement in `router.ts` and the Mac's pre-check in `sync-payload.ts` both use that helper.
- **Tests**:
  - Everything runs on the emulator suite with fixture `chat.db` and AddressBook files built by the tests. No test opens the real `chat.db` or Contacts, sends a message, or runs a load, rebuild or delete against a real Firebase project.
  - Menu states are checked through the pure builder with `packages/daemon/test/menu-support.ts`.
  - Full-text search stays behind its fake.
  - Manual check (owner, optional): a rebuild on the production copy finishes, and the outbox and connected apps still work afterwards.

---

## 3. User Journey

- **The owner links the Mac app to a fresh bridge (F003)**
  - Sync finds no saved position for this bridge. It saves the load target (`chat.db`'s highest `ROWID`) and starts the watermark at 0.
  - The menu shows `Loading history… 0%`.

- **The owner watches the history load, then carries on as usual**
  - Passes send the whole history through `sync.pushMessages` in `ROWID`-ordered chunks of up to 200. Each confirmed chunk moves the watermark, and the menu's percent rises when it next republishes.
  - When the watermark reaches the target, the app records the load as finished. The menu shows `Cloud copy up to date`, and live sync continues as in F005/F006.
  - A text that arrived during the load is sent right after the backlog. Log lines carry only counts and `ROWID` ranges.

- **Months later, the owner chooses Rebuild Cloud Copy… and confirms Rebuild in the warning alert**
  - The app saves the `wiping` phase, the watermark 0 and a new load target. The menu shows `Rebuilding: removing old copy…`, then the running count of removed documents.
  - The sync loop calls `sync.wipe` until the bridge answers `done`. Only `messages` and `chats` are deleted. Send requests, settings, the trusted list and connected apps are untouched.
  - The phase becomes `reloading`, and the reload runs exactly like the first-run load, shown as `Rebuilding: reloading… 42%`.

- **The rebuild finishes**
  - The copy now matches the Mac: deleted messages, forged writes and stale names are gone, and dropped tapbacks and late receipts are restored.
  - The app clears the phase and records when the rebuild finished, which also restarts the schedule's interval. The menu shows `Cloud copy up to date`.

- **The owner restores the Mac from an older backup**
  - On the next pass, the app sees that `chat.db`'s `message` sequence value is below the watermark. It saves the `rebuildRecommended` flag, moves the watermark to 0 and catches up, so every message keeps reaching the cloud copy.
  - The menu icon switches to attention and shows `Messages on this Mac changed. Rebuild recommended.` above `Rebuild Cloud Copy…`.
  - The owner chooses Rebuild Cloud Copy… and confirms, the flag clears as the wipe starts, and the flow above runs.

---

## 4. Decisions

Decided 2026-12-02 by the headless decider (Q1–Q7 by one decider call each; Q8–Q11 together, from three designer pitches). There are no open questions.

- **Q1: Who may call the wipe?** (A) The same gate as `sync.pushMessages`, accepted under A4, with the caller's client ID logged and D04 §6's A4 entry extended to deletes. No reliable Mac-app identity exists to gate on, a fresh sign-in would rule out scheduled rebuilds, and a wipe adds only a recoverable outage. When F009 adds Mac-app identity, it restricts `sync.wipe` first.
- **Q2: First run for an existing install?** (A) A watermark file without the "loaded" marker counts as not loaded, so the app loads history once from `ROWID` 0 after the update. This fills exactly the history F005 left to F007, and the replay is idempotent.
- **Q3: Do live texts wait behind a load?** (A) Yes, one watermark and strict `ROWID` order. A second cursor would break F005's ordering rule and F011's cursor, for a one-time wait of minutes.
- **Q4: History moved backwards?** (A) Move the watermark to 0, catch up without deleting, and prompt a rebuild. Nothing is lost, the store is create-only, and only an explicit owner action deletes.
- **Q5: Where is the schedule kept?** (A) On the Mac, in `userData`. Only the Mac runs it, and a cloud setting would need new procedures and a settings write that D10 rules out. The docs pass drops D03's `settings.rebuildSchedule`.
- **Q6: A rebuild epoch for F011?** (A) No. D03 rule 6 and D10 keep a rebuild off `system`, and nothing reads an epoch yet. The docs pass moves D03's `syncEpoch` notes to F011.
- **Q7: Re-arm the folder watch?** (A) Yes. Nothing else ever retries it, and it is a few lines in code F007 already changes.
- **Q8: Progress display?** (A) One disabled cloud-copy line with a percent, plus a removed-documents count during the wipe. It is the least new surface and keeps F003's icons.
- **Q9: Rebuild action and confirmation?** (A) `Rebuild Cloud Copy…` with a confirmation alert, adjusted: type `warning`, Cancel as the rightmost default, and the item enabled during a plain load so it can answer the prompt. A destructive action needs a warning and a safe default.
- **Q10: Schedule choices?** (A) `Rebuild Schedule` submenu with Off, Weekly and Monthly, anchored at the moment a schedule is chosen. Weekly is the shortest interval the cost budget allows, and choosing never starts a rebuild at once.
- **Q11: The moved-backwards prompt?** (A) The attention icon, a changed tooltip and a menu line, with no pop-up and no Dismiss. The flag is saved so it survives the watermark reset and a restart, and clears only when a rebuild starts.
