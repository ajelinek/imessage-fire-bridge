---
feature: live-message-sync
fid: F005
status: implementing
---

# Live Message Sync (F005) — High-Level Design

## 1. Feature Overview

While the Mac app is linked, every new text the owner sends or receives on the Mac reaches the cloud copy in their own Firebase within seconds. Each text is decoded in full, stored once, and filed under its chat, and each chat lists its people by their Contacts names. Texts that look like one-time codes are flagged, so the read features (F009–F011) can hide them. If the Mac sleeps, restarts or goes offline, sync picks up where it stopped. This is the base that search, reading and history load (F007, F009–F011) build on.

### In Scope

- **New messages flow to the cloud copy**: The Mac app watches the Messages database (`chat.db`, read-only) and sends each new message to the bridge, which stores it in `messages` keyed by its Messages GUID. Messages go in database order (`ROWID`), and storing one again never creates a duplicate. Sync runs only while the app is linked (F003).
- **Faithful, whole text**: Text is read from the plain `text` column or, when that is empty, decoded from the `attributedBody` blob. Long messages arrive whole, with no truncation and no trimming. A message whose only content is an attachment still syncs, with no text.
- **One-time codes flagged, not dropped**: A message from a short-code or alphanumeric sender, or whose text matches a code pattern, is stored with `isOtp: true`. It still syncs, so nothing is ever stored unflagged (D10 note on retired F020). The read features hide flagged messages (F009–F011).
- **Chats with people's names**: Each message's chat is written to `chats` with its participants' handles and Contacts names, whether it is a group, its name, and the time of its latest message. Each message also carries its sender's name. Agents later see "Jane Doe", not `+15551234567`.
- **Only real messages, never deletes**: System rows (group renames, member joins and leaves, group photo changes) and tapback rows are not stored as messages. Sync only adds and updates. A message deleted on the Mac stays in the cloud copy until a rebuild (F007).
- **The bridge's first API procedures, and no logged message content**: Writes go through the bridge's tRPC router, introduced here (D02, D04 `router.ts`; F003 assigned the router to F005 and F012). The router checks the bearer and the API version as the existing app calls do. Message bodies and handles never appear in the app's or the bridge's logs.

### Out of Scope

- **Loading history from before the first link**: On its first run, sync starts at the newest message already in `chat.db`. Loading older history, progress in the menu, rebuilds, and the "history moved backwards" prompt are F007.
- **Changes to messages already synced**: Edits, unsends, reactions, inline-reply links, and later delivered and read times are F006. F005 copies a message's delivered and read times and its error code as they stand when it is inserted, and never revisits them. Tapback rows are skipped here; F006 folds them into their target.
- **Attachments**: Attachment metadata (`attachments`) and captions are F008. F005 stores no attachment fields and uploads no files.
- **Rewriting old messages after a Contacts change**: A message keeps the sender name it had when it was written. A chat's participant names refresh the next time one of its messages syncs. Renaming older messages waits for a rebuild (F007). This is narrower than D03's `senderName` note, which says the sync rewrites names.
- **Reading the cloud copy**: No MCP tools, no `messages_since`, no search, and no `senderTrusted` annotation (F009–F011, F018). The Firestore rules give no client read access to `messages` or `chats`.
- **Menu changes**: The menu does not change. Last sync time, the sync-error badge and the Full Disk Access check are F023 and F024. A sync failure is logged, without message content, and retried.
- **Moving F004's connected-apps calls into tRPC**: `GET /connected-apps` and `POST /connected-apps/revoke` stay REST, unchanged. The fold-in is not part of D10's F005 entry. It is left to the next feature that adds Mac-app procedures (F012) or a later cleanup.
- **`packages/shared` and the phone normalizer**: Neither is created in F005. D03 rule 5 (and the `participants` note) want handles as E.164 or lowercase email, from one shared normalizer that needs a default phone region. F005 stores `chat.db`'s `handle.id` as it is, which is narrower than D03, and matches Contacts by digits. See Field rules for who reconciles it.

---

## 2. Acceptance Criteria

- **Fast, in order, exactly once**: On the emulator suite, with a fixture `chat.db`, a new message row reaches `messages` within 5 seconds of the change being written. A burst of rows lands in `ROWID` order: a reader never sees a message without every earlier synced message already present. Restarting the app, retrying a failed call, or running the same pass twice leaves exactly one document per GUID. A message already stored is left as it was, so `updatedAt` does not move; a chat differs only in `syncedAt`. Re-running sync over a message never clears fields F005 does not own, such as `reactions`.
- **Catch-up with no gap**: Messages added while the app was stopped, the Mac was asleep, the network was down, the bridge was unreachable, or the app was signed out all arrive once sync runs again, in order and with none missing. The app resumes after the last `ROWID` the bridge confirmed, not after the last one it read. A pass that fails partway sends nothing past the failed call, and the next pass starts again from the first unconfirmed message.
- **Decoding is complete and exact**: Fixture rows decode byte-for-byte: plain `text`, `attributedBody`-only rows (short, emoji, and the long forms that need the two- and four-byte length prefixes, including messages longer than 127 bytes and longer than 65,535 bytes), and text with leading or trailing spaces, which are kept. A blob that cannot be decoded falls back to the `text` column and never stops the sync. Group renames, member changes and tapbacks produce no message document.
- **Names and flags are right**: A message from a Contacts person carries that person's name in `senderName`, and its chat's `participants` carry each name. A handle with no Contacts card carries `null`, and the message still syncs. When Contacts can't be read, every name is `null` and sync keeps going. A message from a short code such as `32665`, or one reading "Your verification code is 482913", syncs with `isOtp: true`. "See you at 1230 on Friday" syncs with `isOtp: false`.
- **Nothing leaks, nothing widens**: A sync run with sentinel bodies and handles leaves none of them in the app's log output or in the bridge's emulator logs, error responses included. An owner-claim session, the one F003's `/firebase-token` mints, is still denied every read of `messages` and `chats`. A connector token (audience `/mcp`) and an incompatible API version are refused by the sync procedure. A revoked app's token is refused on its next call (F004).

### Key Constraints

- **Reuse first; one sanctioned new dependency pair**:
  - The bridge gains `@trpc/server` 11.32.2, the version pinned and proven in the F000 spike (`spike/src/functions/router.ts`), and the app gains `@trpc/client` at the same version. tRPC is the confirmed API (D02 §3). No other new runtime dependency.
  - `chat.db` and the Contacts database are read with the built-in `node:sqlite` (`DatabaseSync`, `readOnly: true`), as the spike's `chatdb-probe.ts` does. Electron 45's main process runs Node 24.22.3 with `node:sqlite` (SQLite 3.54.1) available, so `better-sqlite3` and native rebuilds are not needed.
  - The `attributedBody` decoder is a port of the iphone plugin's algorithm: a marker scan for `0x01 0x2B`, an `NSString` fallback, the three-tier length (`<0x80`, `0x81`+uint16, `0x82`+uint32), UTF-8, and no trim (`skills/imessage/references/attributed-body.md`). Its reference blobs (`tests/test_server.py`: two text blobs, plus malformed and tiny non-text ones) become fixtures; the emoji and long forms are built in the same form. This settles D02's open "decoder port" question.
  - Contacts names come from the AddressBook databases (`~/Library/Application Support/AddressBook/Sources/*/AddressBook-v22.abcddb`), read the way the plugin's `contacts.py` does.
- **The router**: `packages/function/src/router.ts` holds one tRPC router, mounted at `/trpc` behind the existing `appBearer` (base-URL audience, F004 revocation check). The API-version check reuses `compareApiVersions`. A mismatch is refused with HTTP 409 and the bridge's version, and the app maps it to its existing `ApiVersionMismatchError`. F005 adds one mutation, `sync.pushMessages`. It also sets the pattern later procedures follow: the context is `{ uid, clientId }` from the verified token, and inputs are zod schemas.
  - `API_VERSION` goes from 1 to 2. A new app against an old bridge then gets F003's "redeploy the bridge" status at link time, instead of silent 404s on every sync call.
  - Error responses and log lines never echo input values: the tRPC error formatter drops zod issue details that quote input. `/trpc` paths are logged without the query string, as `logRequest` already does.
  - The daemon reaches the router through `@trpc/client`, with the same bearer and API version as `callBridge`. Refresh-and-retry-once is `App.withRenewedSession` (`callBridge` has no 401 handling), which only recognizes a `BridgeRefusalError` with status 401. So the tRPC client's link maps a 401 to `BridgeRefusalError(401)` and a 409 to `ApiVersionMismatchError`, and `withRenewedSession` and the API-mismatch status then apply unchanged.
  - **Router type**: The daemon takes the `AppRouter` type with a type-only import of `packages/function/src/router.ts`. Unlike `api-contract.ts` and `web-config.ts`, which are dependency-free leaf modules the app compiles on purpose, `tsc -p tsconfig.build.json` (`rootDir ..`) emits every file in the program, even one reached only by `import type`. The bridge's `router.ts` and what it imports (`firebase.ts`, `oauth.ts`, `connected-apps.ts`) would therefore land in the app's `lib/function/src`. The chosen route: keep the import and have `scripts/build-app.mjs` delete everything under the staged `lib/function/src` except `api-contract.js` and `web-config.js` before packaging, with a check that the staged app holds no other bridge file. This needs no `packages/shared`, no new build-order dependency, and no change to the router's source.
- **What one call writes**: `sync.pushMessages` takes up to 200 messages and the chats they belong to, at most about 1 MiB of JSON. It writes them in one Firestore batched write, so a call lands all or nothing. That batch holds at most 400 writes, under the 500-write limit.
  - Messages are stored once by `messageGuid`: the call reads the 200 documents first (one `getAll`) and writes only the messages not yet stored, so a replay of an unchanged message writes nothing and `updatedAt` keeps meaning D03's "changed" for later changes-since readers (F006, F010). Chats are upserted by `chatGuid` with merge writes that set only the fields F005 owns. A re-run never clears F006's `reactions` or F008's `attachments`.
  - Message fields written: `chatGuid`, `rowid`, `isFromMe`, `senderHandle` (null when from me), `senderName`, `service`, `text`, `isOtp`, `sentAt`, `deliveredAt`, `readAt`, `error`, `updatedAt` (server time, set when the message is first stored), `schemaVersion` (1).
  - Chat fields written: `service`, `isGroup` (`chat.style` 43), `displayName` (the group's name, or the other person's Contacts name in a one-to-one chat, else null), `participants` (`[{ handle, name }]`), `participantHandles`, `lastMessageAt` (the `sentAt` of that chat's newest message in the call), `syncedAt` (server time, refreshed on every call), `schemaVersion` (1).
  - The bridge validates shapes and limits but recomputes nothing. Decoding, names and `isOtp` are the Mac's job (D02).
- **The sync loop (daemon)**:
  - **Triggers**: A watch on `~/Library/Messages` (to re-arm when the files are created or replaced) plus per-file `fs.watch` watches on `chat.db` and `chat.db-wal`, debounced 500 ms. A folder watch alone (FSEvents) does not fire for in-place writes to a `chat.db-wal` that Messages holds open; the per-file watch (kqueue) does (found while building TS001). Also: a 60 s safety poll, waking from sleep (`powerMonitor` `resume`), becoming Linked, and retry backoff. This settles D02's open "change detection" question.
  - **Single flight**: One pass runs at a time. A trigger during a pass queues one more pass.
  - **Each pass**: Opens `chat.db` read-only, reads rows with `ROWID` greater than the watermark in `ROWID` order, and closes it again. The Contacts lookup is reloaded only when the AddressBook files change.
  - **Which rows count**: Rows with `item_type != 0` (system events) or `associated_message_type != 0` (tapbacks and other associated rows) are skipped. Skipping still moves the watermark past them.
  - **A row with no chat link yet** (no `chat_message_join` row): the pass stops before that row and retries it on later passes. If the row is still unlinked after 2 minutes, it is skipped with a logged count, so one bad row can't stall sync.
  - **Calls**: Rows go to the bridge in chunks, one call at a time, in order. The watermark advances only after the bridge confirms a call.
  - **Failures**: A 401 refreshes the bridge session and retries once, as F004's calls do. A refused refresh signs out as in F003. A network or server failure retries with backoff, starting at 5 s and doubling to 5 minutes, and any trigger retries early. A 409 holds the link at F003's API-mismatch status. Sync stops while the app is not Linked and resumes from the watermark when it links again.
- **The watermark**: The last `ROWID` the bridge confirmed, kept in a small JSON file in the app's `userData` directory together with the bridge's base URL. It is written only after a confirmed call. If there is no file, or it names another bridge, sync starts at `chat.db`'s current highest `ROWID`, so nothing older is sent (history is F007's job). The cloud copy is never queried for a cursor. That avoids an index and a read per start. Reconciling the cloud copy against `chat.db` (restores, new Macs) is F007's job.
- **Field rules**:
  - **Times**: `date` columns are Apple-epoch nanoseconds from 2001-01-01, and values below 10¹² are read as seconds (older rows). Zero means not set.
  - **Handles**: Stored as `chat.db`'s `handle.id`, with emails lowercased. This is narrower than D03 rule 5: a handle that is not already E.164 (short codes, some SMS numbers) is stored in its `chat.db` form in `senderHandle`, `participants` and `participantHandles`. The feature that introduces the shared normalizer (`packages/shared`, with the default phone region) reconciles it: it normalizes on write from then on, and an F007 rebuild rewrites the older documents, so readers that match by E.164 (`array-contains` on `participantHandles`, send targets) don't miss them. Until then no F005 reader depends on the format, because nothing reads `messages` before F009. Normalizing now was rejected because it needs a new package and a region setting that nothing has yet.
  - **Contacts matching**: Phone numbers match on their last 10 digits, the same rule as `trustedUsers` (D03). Emails match case-insensitively. A name is the card's first and last name, else its organization. Two cards with the same number resolve to the same one every time.
  - **Service**: `iMessage` and `RCS` map as they are. `SMS` becomes `MMS` when the chat is a group or the message has an attachment.
  - **Text**: Object-replacement placeholders (`U+FFFC`) for attachments are removed. A message with no text left stores `text: null`.
- **One-time-code rule** (Mac side; both directions):
  - **Short-code sender**: A message is flagged when its sender handle is neither an email address nor a full phone number: a short code of 3–8 digits, or an alphanumeric sender ID.
  - **Code pattern**: A message is also flagged when its text has a standalone 4–8 digit code (optionally split once by a space or hyphen, or prefixed like `G-`) and a keyword, matched case-insensitively. The keywords are `code`, `passcode`, `verification`, `verify`, `OTP`, `one-time`, `2FA`, `two-factor`, `security code`, `login`, `log in`, `sign in`, `sign-in`, `PIN` and `authentication`.
  - False positives are accepted, because a flagged message is still stored and only hidden from MCP.
- **Logs**: App lines carry counts, `ROWID` ranges, durations and error classes only, never text, handles, names, chat names or GUIDs. `node:sqlite` and decoder errors are logged by class, not by message, when the message could quote row data. The bridge logs only the request line, plus a `sync pushed: messages=<n> chats=<n> client=<id>` line.
- **Security Rules unchanged, and A4 now covers writes**:
  - `firestore.rules` already denies every client read and write outside the outbox. F005 adds no match blocks, and a rules test pins that `messages` and `chats` stay unreadable with the owner claim.
  - **A4 now covers writes (decided 2026-12-01, decider 3-0)**: Like `/firebase-token`, `sync.pushMessages` accepts any owner-approved client's base-URL token. Under the accepted risk A4 (owner F009), such a client could now also write forged messages and chats into the cloud copy, not only read the outbox. F005 accepts this as part of A4 and adds no restriction: nothing reads `messages` until F009, only clients the owner approved on the consent page can get a token, and revocation is checked on every call. A4 keeps its owner and deadline: it must close before F009 lets agents read messages, and before F012. Because sync never deletes and writes are keyed by Messages ID, forged writes made before A4 closes would persist, so closing A4 at F009 must also remove or rebuild data written by non-Mac clients (for example with the F007 rebuild) before message tools reach connectors. D04 §6 records the widened A4.
- **Cost**: Each call costs at most 201 Firestore reads (the F004 revocation check plus the stored-already read of up to 200 messages) and at most 400 writes. At tens to hundreds of messages a day, coalesced by the debounce, that is a few hundred to a few thousand reads and writes a day, far inside the $5 target. The safety poll calls the bridge only when there are new rows.
- **Tests**:
  - **Automated**: Everything runs on the emulator suite (Firestore enterprise edition, as configured) and Vitest. The `chat.db` and AddressBook databases are fixtures built by the tests with `node:sqlite`, holding only the columns read. The reader takes its paths as arguments, so no test opens the real `chat.db` or Contacts. No test sends a message.
  - **Manual checks** (on the owner's Mac, read-only): a received text and a sent text each appear in the production `messages` collection within seconds. The text is right and the sender is named. A text received while the Mac slept arrives after wake.

---

## 3. User Journey

- **The owner's Mac app is linked, as after F003, and someone texts the owner**
  - Messages writes the new row to `chat.db`. The app's watch on `~/Library/Messages` fires, and after a 500 ms debounce one sync pass starts.
  - The pass opens `chat.db` read-only and reads the rows after the watermark. It skips system and tapback rows, decodes each message's text (falling back to `attributedBody`), looks up the sender's and participants' Contacts names, and sets `isOtp`.

- **Within seconds, the text is in the owner's cloud copy**
  - The app calls `sync.pushMessages` on the bridge's new `/trpc` endpoint, with its access token and API version. The bridge checks both, including F004's revocation check, as for `/firebase-token`.
  - In one batched write, the bridge stores the message under its GUID (if it is not already there) and upserts its chat under the chat GUID, with participants, names and `lastMessageAt`. The app then saves the confirmed `ROWID` as its watermark.
  - Neither log carries the text, the handles or the names.

- **The owner replies from their phone, and a verification code arrives**
  - The reply syncs the same way, with `isFromMe: true` and no sender handle. The code message syncs with `isOtp: true`, so later read tools can hide it.

- **The Mac sleeps and later wakes**
  - Texts keep arriving in `chat.db` while the Mac sleeps. The watermark stays at the last confirmed `ROWID`.
  - On wake, or on relaunch after a restart, a pass sends everything after the watermark in `ROWID`-ordered chunks of up to 200. The cloud copy catches up with no gap and no duplicate.
