# D02 — System Architecture

**Last updated**: 2026-11-30
**Inputs**: [D01 Project Overview](D01-project-overview.md), [Domain Knowledge](../context/domain-knowledge.md)
**Scope**: System shape, the three moving parts, and auth boundaries only. All TypeScript (owner decision, 2026-11-28; replaces the earlier Python decision). Each component gets its own detailed design later. Everything here is *proposed* unless marked **Confirmed**.

## 1. Architectural Style & Patterns

- **System shape**: Three cooperating parts around a shared Firestore database:
  - **Mac daemon**: the only part that touches Apple software.
  - **Bridge function**: a single Cloud Function serving a remote MCP server.
  - **Firestore Enterprise**: the data store.

  The function exposes one **tRPC** API. MCP tools and the menu-bar app call the same procedures, and every write goes through it. Firestore is both the message store and the command queue: sends wait in an **outbox** that the daemon listens to directly. Because of this, reads keep working while the Mac is offline, and sends queue until it returns (D01 decision). There is no heartbeat; the outbox status is the only send signal agents rely on.
- **Key drivers** (D01):
  - Single owner, bring-your-own Firebase, open-source setup.
  - Any MCP client can connect.
  - Search must work while the Mac sleeps.
  - A thin send API: any recipient, any volume. `trustedUsers` is an AI guard that skills read, not a send gate.
  - Low cost at personal scale.
- **Expected demand**:
  - One user.
  - Tens to low hundreds of messages ingested per day.
  - History of roughly 10⁴–10⁶ messages, which drives backfill time and index size.
  - A handful of MCP calls per session.
  - Sends are rare.
- **Deployment**:
  - The owner's Firebase project (Blaze plan) hosts the function and the Firestore Enterprise database.
  - Exactly one of the owner's Macs runs the daemon as a **menu-bar app**, built from source and signed locally, registered to start at login and restart if it stops. **Confirmed** (see §2).
  - The owner's iPhone relays SMS, MMS and RCS.
  - The function scales to zero; a cold start on the first MCP call is acceptable.
- **Communication & integrations**:

  ```
  MCP client (Claude / any) ──MCP + OAuth──▶ Bridge function (tRPC) ──Admin SDK──▶ Firestore Enterprise
  Menu-bar daemon ─────────tRPC + OAuth──────────┘                                     │
     ▲                                                                                  │
     └──────────── onSnapshot (outbox, read-only, Firebase custom token) ◀─────────────┘
     │ reads chat.db (FDA) · sends via AppleScript → Messages.app ──▶ iMessage / iPhone relay (SMS)
     └ optional: configured caption command (Claude, Codex, or local model)
  ```

  - **MCP clients → function**: MCP over Streamable HTTP. Clients connect from their own cloud, not from the device, so the endpoint must be public HTTPS.
  - **Function → Firestore**:
    - Searches go through a Pipeline `search()` stage.
    - All other reads and every write use Core operations.
  - **Daemon → function**: All mutations, and all reads that aren't event-driven, go through tRPC. Until the router lands (F005/F012), the F004 connected-apps list and revoke are two small REST calls behind the same bearer and API-version check as `/firebase-token` (D04 §2), folded into tRPC later.
    - Batch procedures insert new messages and chats, and update changed ones, keyed by GUID.
    - It writes send status and attempt records, settings, and the trusted list.
  - **Daemon → Firestore**: Used only where an event is needed. The daemon holds a read-only `onSnapshot` listener on open outbox items (`scheduled`, `queued`, `retry_wait`, `claimed`, `sending`), so a send request arrives immediately with no polling. A query can't compare against "now", so the listener receives all scheduled items and the daemon fires each one with a local timer when it comes due (F016: each timer waits at most a minute before checking again, so a far `sendAt` never overflows Node's timer and a send due while the Mac slept goes out within a minute of waking; the bridge's claim decides due-ness by server time).
  - **Realtime "new message" feeds**: Any TypeScript client signed in as the owner, such as the menu-bar app or a future web view, can `onSnapshot` a query like "messages after cursor X" to get new texts as events. MCP clients cannot hold a listener over MCP, so they use a `messages_since(cursor)` tool instead.
  - **Daemon → Apple**:
    - It reads `chat.db` read-only. SQLite emits no cross-process change events, so changes are detected by watching `chat.db-wal` with FSEvents. Each event triggers a query for rows with `ROWID` greater than the last one seen, plus rows whose `date_edited`, `date_retracted`, `date_delivered` or `date_read` is later than the last scan. Tapback rows update their target message.
    - It sends with AppleScript through Messages.app: to the chat first, then to the handle as a participant. For a new recipient that still fails, it opens an `imessage:`/`sms:` URL and presses Return through System Events. This needs Accessibility permission and an unlocked screen.
    - It confirms a send by finding the `is_from_me` row for the same `to`, inside the attempt's time window, with the same text hash.
- **Risks & safeguards**:
  - **Prompt injection → unwanted send** (inbound texts are untrusted, and the system can send). By owner decision, the API does not restrict recipients or volume. Safeguards:
    - Every message returned to an agent carries `senderTrusted`. Skills auto-respond or act only for trusted senders, and confirm everything else.
    - Only the owner can change `trustedUsers`, from the menu-bar app. MCP exposes it read-only, so a malicious text cannot make an agent trust its sender.
    - Tool descriptions mark message content as untrusted input.
    - The bridge ships its own skills over MCP (F022, the MCP Skills extension): confirm before send, the trusted-people policy, and action items with the `messages_since` cursor. Clients without skills support get the same rule text in the tool descriptions, from the same source.
    - Residual risk, accepted by the owner: a compromised or careless agent can send to anyone.
    - Every request and attempt is recorded on its outbox document, which serves as the send audit trail.
    - A global pause flag stops all sends (F019). Only the owner sets it, from the Linked menu's "Pause All Sends" checkbox (`settings.setSendsPaused`, Mac-app only); agents read it through the read-only MCP tool `sending_paused` and cannot change it. The function checks it in `outbox.claim`'s transaction, which starts every attempt (first, retry, scheduled come due), so a pause also stops sends already in retry. While paused, new requests are accepted and wait. The Mac app holds the paused state in one owner (`send-pause.ts`), learns of a pause it did not make from a claim answered paused, and on resume releases the waiting requests in its usual order (oldest `createdAt` first among those due). An attempt already claimed when the pause lands finishes.
    - Messages flagged as one-time codes are hidden from MCP, so an injected agent cannot read and forward a login code.
  - **Credential theft**:
    - No service-account key is ever stored on disk.
    - The daemon's credential (the function's OAuth refresh token) lives in the macOS Keychain.
    - The OAuth layer accepts only the owner: client sign-up is disabled in Firebase Auth, so the admin-created owner user is the only one that can sign in (owner decision, 2026-11-29; see D04 §4).
  - **Duplicate or lost sends**:
    - Each request carries a client-supplied request ID.
    - The daemon claims an outbox item with a transaction, and marks it `sending` just before calling AppleScript.
    - A send is confirmed against `chat.db`. A row that sent with no error is never sent again.
    - Only hard errors count as failures: an AppleScript error, no matching row after the grace window, or a non-zero `message.error`. Retries use backoff and fall back to SMS (D01).
    - Recovery (F015): a `claimed` or `sending` item whose lease has expired (by server time) and that the daemon is not sending right now is recovered, on restart or after a bridge outage mid-send. A `claimed` item goes back to the queue without an attempt: `sending` is marked before the AppleScript call, so a claimed one was never sent. A `sending` item is checked against `chat.db` first, from the Mac's own send-start time; a clean row that no other request has taken means sent. A `sending` item with no match becomes a failed attempt only after the lease, which is the grace window, because Messages may write the row late. Recovery never sends.
  - **Two Macs**: Not supported. The setup guide states that the daemon runs on one Mac only; a second daemon would send twice.
  - **Apple regressions in AppleScript or `chat.db`**: Keep Apple access behind narrow adapters inside the daemon, and run a "doctor" health check.
  - **Firestore Enterprise search is still Preview**: Isolate search behind one function module, and do not use the emulator for search tests (it is not supported there).
  - **Privacy**: Message bodies are stored as plaintext by design (D01). Firestore Security Rules allow **read-only** access **only for the owner's Firebase UID**, and only to the collections a listener needs (the outbox). All client writes are denied; writes go through the function, which bypasses rules through the Admin SDK and enforces the same owner check in code.

## 2. Major System Components

- **Mac daemon / menu-bar app** (TypeScript, on the owner's Mac): An Electron `.app` bundle, built from source and signed locally, that is both the macOS interface and the background worker. A rebuild changes the signature, so the owner re-grants permissions afterwards. Because the `.app` is the responsible process, it holds the Full Disk Access grant itself, so no separate launcher is needed. It is registered as a per-user LaunchAgent with KeepAlive, installed by the build command. It starts at **login**, not boot, because Messages needs a logged-in session. Unattended reboots need auto-login, which FileVault prevents. The menu shows status, pending and scheduled sends, sign-in, the pause switch, the trusted list, the rebuild (on demand or scheduled), the keep-awake toggle, and doctor. Problems such as a failed send, a lost permission or a sync error show as a menu-bar badge. It owns everything local:
  - Change detection on `chat.db` and decoding: `attributedBody`, tapbacks, edits and unsends, threads, and one-time-code flags. System rows (group renames, member joins) are skipped.
  - Contact names on messages.
  - Insert and update sync, plus the rebuild (wipe and reload).
  - The outbox listener and local scheduler for `sendAt`.
  - Keeping the owner's time zone in step (F016): the Mac's zone, read fresh from `/etc/localtime`, is sent with `settings.setOwnerTimezone` each time the link opens and again whenever a periodic check finds it changed.
  - AppleScript send with retries, backoff, SMS fallback, and the new-recipient fallback.
  - Send confirmation and crash recovery.
  - Optional attachment captioning through a configured command. A message with attachments waits for its caption (up to 2 minutes) before it is inserted.
  - Setup and doctor commands.
  - Optional keep-awake while sends are pending (F025, implemented): while the owner's `keepAwakeWhileSending` setting is on (off by default), the app is linked and the outbox listener holds any open request, `keep-awake.ts` holds one `powerSaveBlocker` assertion (`prevent-app-suspension`) and releases it as soon as any of the three ends. The Settings panel turns it on or off from the bridge's settings each time it loads them, from link time on, whether or not the popover opens.
  - The tray popover (F017): a frameless window under the menu-bar icon, opened from the Linked menu's "Open Bridge Panel…", that hosts self-contained panels (D05 §1). Its first panel, Pending Sends, lists the bridge's open send requests and edits or cancels them through the same tRPC procedures the MCP tools call; its second (F021), Send History, shows the most recent sends read-only, newest first, failures highlighted, each with its requesting app and attempts (`outbox.history`). Its third, Settings (F025), reads and changes the owner's settings (`settings.get` / `settings.update`, the Mac app's only). Its Permissions panel (F024, after Status) shows the permissions check below; it makes no bridge call. Its last panel, Health Check (F027), runs the end-to-end health check below. F027 also adds "Run Health Check…" to every state's menu (opening the popover on that panel), so the popover, and with it the Permissions panel, is reachable while signed out or unlinked.
  - Pause all sends (F019): the Linked menu's "Pause All Sends" checkbox pauses and resumes every send through `settings.setSendsPaused`. While paused the sender claims nothing (no timer for queued, scheduled or retry_wait requests; lease recovery still runs and never sends), and the Pending Sends panel shows a read-only paused notice.
  - Menu-bar status and alerts (F023): after "Pause All Sends", the Linked menu shows when sync last confirmed a pass ("Last synced 3:42 PM"; "Not synced yet" before the first) and how many sends are pending and scheduled ("2 pending · 1 scheduled", counted from the link's open requests), then one line per active attention source, most blocking first. Each source raises the existing attention icon and adds a tooltip part, and clears when resolved:
    - **Sync error**: sync has failed with no confirmed pass for at least a minute, counted from the start of the first failed pass in the run (a timer raises it at the mark; a 60 s call timeout that lands past it raises it at once). The next confirmed pass clears it, and so does leaving Linked. While the Mac sleeps the run is forgotten, so a blip at wake never badges. The threshold is an option tests shorten (`syncErrorAfterMs`). Line: "Messages aren’t syncing; retrying on its own" (disabled).
    - **Failed send**: the bridge's newest page of send history (the Send History panel's fetch, 50) holds a failed request updated after the owner's acknowledgment. The acknowledgment moves forward only when the Send History panel reports that it showed the failure (window visible, History tab selected, a loaded list holding it), never past the newest failure main gave it; a refetch while the window is hidden never acknowledges. It is kept on this Mac in `failed-sends.json` in the app's data folder (the bridge URL and a time only). A later failure raises it again; a first run with old failures in the newest page raises it once. Line: "A send failed — Show in History…", which opens the popover on the History tab.
    - **Permission lost** (F024, first): a permission seen granted earlier in this run is now missing (below). Line: "A permission was lost — Check Permissions…", which opens the popover on the Permissions tab. A permission missing since launch shows in the panel but never raises it.
    - The tooltip reads "iMessage Fire Bridge: Linked" plus, in order, each active source's phrase ("a permission was lost", "messages aren’t syncing", "a send failed"), "rebuild recommended" (F007) and "sending paused". A pause never raises the icon. Outside Linked nothing of this shows. Sources join through the seam in `status-view.ts` (D05 §3).
    - The popover's read-only Status panel (after Settings) shows the same status and announces changes on the shell's footer (D05 §5).
  - Permissions check (F024): `permissions.ts` (`PermissionCheck`, `BridgeApp.permissions`) checks Full Disk Access (opens `~/Library/Messages/chat.db` read-only and reads one value; any failure is missing), Automation for Messages (a fixed AppleScript through `osascript` that counts Messages' accounts only if Messages is already running, so it never launches Messages or sends: `-1743`/`-1744` is missing, Messages not running keeps the last known answer, any other failure is not checked yet) and Accessibility (`systemPreferences.isTrustedAccessibilityClient(false)`, passed in by `main.ts`, which never prompts). It checks at start and then every minute from `start()` until `stop()`, in every app state, and explicitly whenever the popover opens or the owner chooses Check Again. The background poll runs the Automation probe only while Automation is granted (a decided grant never prompts, so a revoke is caught within one poll); only explicit checks can show macOS's consent prompt. The Permissions panel (D05 §5) shows each permission as Allowed, Not allowed or Not checked yet, with a reason and an Open System Settings button that opens that permission's fixed `x-apple.systempreferences:` pane. Rebuild note: `scripts/build-app.mjs` stamps a fresh build id into the app (`build-info.json` beside `bridge-config.json`); the check keeps, per permission, the build id it was last seen granted under in `permissions.json` in the app's data folder (nothing else). A permission missing now and last granted under another build is shown as needing to be allowed again, with a "This app was rebuilt" note; an unpackaged (emulator) app has no build id and never shows it. Nothing logs probe output or row data.
  - End-to-end health check (F027): `health-check.ts` (`HealthCheck`, built in `main.ts` from the core's `status`, `permissions`, `sendPause` and `callBridge`; no new state owner in `BridgeApp`) runs only when the owner chooses Run in the Health Check panel. Steps, in order: sign-in and the live link (read from the app's status), permissions (an explicit `PermissionCheck.check()`, run in every state), then, only with a phone number or email the owner named in that run, a test send (`outbox.create` through the normal outbox and sender, confirmed `sent`), that message reaching the cloud copy (`read.messagesSince` from a cursor taken before the send, until its `sentMessageGuid` appears), search finding it (`read.searchMessages` by the run's token) and its delivery (`outbox.status` `delivered`, set when sync uploads the delivery receipt). One owner-named send covers the last four steps. Each step ends passed, failed or skipped; a failed or skipped step names the part of the system to look at and one fix hint. Every wait is bounded (sent within 90 s, cloud copy 60 s, search 30 s, delivery 120 s from the send), and a run that ends without the text sent cancels its request (`outbox.cancel`), so nothing goes out later. With sending paused (F019), nothing is queued and the send steps are skipped with a hint. Safety: nothing is sent without a handle given to that run; nothing is defaulted from contacts, history or the trusted list; the last handle is kept in memory only to pre-fill the field; the text is fixed and self-identifying ("iMessage Fire Bridge health check <token>. You can delete this message.", a letters-only token, so it is never a one-time code). One run at a time, results kept in memory until the next run, no attention badge (the owner started it and sees the result). Nothing logs the handle or the text. No bridge change: it uses existing procedures only.
    - The app keeps running in the menu bar when its windows close (`window-all-closed` is a no-op, the popover hides on blur or Escape, and `LSUIElement` hides the Dock icon).

  It exposes no network port, apart from the short-lived loopback redirect during sign-in.
- **Bridge function** (TypeScript Cloud Function, in the owner's Firebase project): Owns the API and the remote MCP surface:
  - One tRPC router. MCP tools are a thin adapter over its procedures, and the menu-bar app calls the same procedures.
  - The tool set: search, read thread, list chats, send, schedule, send status, messages since a cursor, and (F017) `list_pending_sends`, `edit_send` and `cancel_send` (edits only while scheduled or queued; cancels while scheduled, queued or retry_wait, never once the Mac is sending), and (F021) `list_send_history` (read-only: every send request, newest first, with its requesting app and attempts, no bodies), and (F018) `list_trusted_people`, read-only. No tool writes the trusted list: the owner adds, edits and removes people in the Mac app's tray popover (Trusted People panel), and the router's `trusted.add`/`update`/`remove` are Mac-app-only (`macAppProcedure`), so a write from any other client is refused by the bridge itself.
  - OAuth 2.1 authorization and the single-owner lock for every client, the daemon included, plus a `/firebase-token` endpoint that gives the daemon a custom token for its listener.
  - Annotating messages with `senderTrusted` from `trustedUsers`, and omitting one-time-code messages from MCP.
  - Every write: messages, chats, outbox, settings, and the trusted list.
  - An `apiVersion` check on every call, which rejects an incompatible daemon with a clear "update the app or redeploy the function" error.

  It holds no Apple logic and no long-lived state; all state lives in Firestore.
- **Firestore Enterprise database** (Native mode): Five collections, defined in [D03](D03-common-data-model.dbml):
  - `chats`
  - `messages`
  - `outbox`
  - `system` (settings, trusted users)
  - `oauthClients`
- **External dependencies**:
  - Apple Messages.app and `chat.db`.
  - iPhone Text Message Forwarding.
  - Google OAuth / Firebase Auth as the identity provider.
  - MCP clients.

## 3. Technology Stack

- **Language: TypeScript (strict) on Node.js 22 LTS, all components** — **Confirmed** (owner, 2026-11-28)
  - **Rationale / source**:
    - The Firebase JS client SDK gives the daemon realtime `onSnapshot` as the owner, under Security Rules. Python has no supported equivalent.
    - `firebase-functions` Node `onRequest` is Express-based, which the MCP TypeScript SDK supports directly, so no ASGI/WSGI adapter is needed.
    - The MCP TypeScript SDK is the reference implementation.
    - Trade-off: the Python `iphone` plugin is no longer reused directly. Its decoding logic and `references/attributed-body.md` become the porting spec.
- **Monorepo and tooling**: A root `pnpm` workspace (`packages/*`). `packages/function` exists, and `packages/daemon` arrives with F003 (built with `@electron/packager`, a devDependency of the daemon only, signing ad hoc by default). `packages/shared` (types, Firestore schemas, validation) is still deferred to F005/F012; until then the `apiVersion` constant and the version-check helper live in a dependency-free leaf module in `packages/function` (`src/api-contract.ts`), imported by the daemon from source. There is no ESLint or Prettier yet: `pnpm typecheck` (`tsc --noEmit`) stands in for lint, and Biome is the follow-up if linting is needed.
  - **Rationale / source**: Shared types between the daemon and the function prevent schema drift.
- **API: tRPC** — **Confirmed** (owner, 2026-11-29)
  - **Rationale / source**: One typed router serves both MCP tools and the menu-bar app, so each operation is written once. The daemon sends the shared `apiVersion` on every call.
- **MCP server: `@modelcontextprotocol/server` (SDK v2)**, stateless, answering both the 2026-07-28 `server/discover` and the 2025-11-25 `initialize` (built in F002).
  - **Rationale / source**: The reference SDK. Stateless mode suits scale-to-zero. v2 has no authorization-server helpers, so the OAuth server (auth router with metadata, DCR and token endpoints) stays on the deprecated `@modelcontextprotocol/server-legacy/auth` and must move off it before SDK v3; bearer-token middleware comes from `@modelcontextprotocol/express` ([MCP TS SDK](https://github.com/modelcontextprotocol/typescript-sdk), D04 §6). The SDK has no server-side CIMD support, so the function fetches CIMD documents itself.
- **Function hosting: Cloud Functions for Firebase (2nd gen, Node 22)**, a single `onRequest` HTTPS function — **Confirmed** (single function, D01).
  - **Rationale / source**: An Express-compatible request and response, the Admin SDK through Application Default Credentials, and scale-to-zero.
- **Database: Firestore Enterprise edition, Native mode** — **Confirmed**
  - **Rationale / source**: D01 needs full-text search ([text search](https://docs.cloud.google.com/firestore/native/docs/text-search)). The function runs search through Admin SDK pipelines ([pipelines](https://firebase.google.com/docs/firestore/pipelines/get-started-with-pipelines)). The daemon uses Core operations only, for writes and realtime listeners.
- **Daemon runtime: Electron menu-bar `.app`** — **Confirmed** (owner, 2026-11-29)
  - A tray-only window, with the main process doing all daemon work. Users build it from source.
  - Uses a tRPC client for all writes and reads, the `firebase` JS SDK (Auth plus Firestore) only for the outbox listener, and `better-sqlite3` (or `node:sqlite`) to read `chat.db` read-only. Sends run through `osascript` in a child process. The Keychain holds the function's OAuth tokens and client registration, written through `/usr/bin/security -i` with the command and hex-encoded value (`-X`) on stdin. The item's ACL trusts `/usr/bin/security`, so any same-user process can read it through that tool without a prompt: an accepted risk for a single-owner Mac with a revocable, owner-locked credential.
  - Starts at login and restarts after a crash through one per-user KeepAlive LaunchAgent (`RunAtLoad`, `KeepAlive` `SuccessfulExit: false`) installed by the build command; a menu Quit exits 0 and stays quit.
  - **Rationale / source**:
    - TCC checks Full Disk Access against the responsible process, and the signed `.app` is that process.
    - The hardening rules from the plugin's bridge still apply: no arbitrary code execution paths, and environment variables that could redirect execution get stripped.
    - GUI AppleScript requires a logged-in session.
- **Attachment captioning (optional)**: The daemon runs the owner's configured command template with the attachment path and stores only the returned text. Claude and Codex are built-in presets; any other command works, including a local model. The command lives in local config only, never in Firestore.
- **Security and privacy**: OAuth 2.1 for clients, a single-owner allowlist, owner-UID-only Security Rules, no service-account keys on disk, Keychain secrets, and TLS in transit.
  - **Rationale / source**: D01 constraints, MCP spec 2025-11-25, and GCP key guidance (domain knowledge §6).

### Auth requirements

| Path | Who authenticates | Mechanism (proposal) | Enforced by |
|---|---|---|---|
| MCP client → function | Owner, through the client | OAuth 2.1 with Protected Resource Metadata (RFC 9728) served by the MCP TypeScript SDK's auth router. The function also acts as the authorization-server facade: it issues its own tokens to clients registered through DCR or CIMD. Its `/authorize` step serves a small page that uses the **Firebase Auth JS SDK's Google sign-in**; the function checks the resulting ID token with Admin `verifyIdToken` | Firebase Auth has client sign-up disabled, and the owner's user is created by an admin, so only the owner can sign in. The function accepts any signed-in user and never mints tokens for another UID (D04 §4). Registered apps live in `oauthClients` for troubleshooting and per-app revocation. Codes and tokens are signed JWTs and are not stored |
| Function → Firestore | The function's runtime service account | Admin SDK with Application Default Credentials and no key file | IAM; Security Rules are bypassed by design |
| Daemon → function | The owner, through the menu-bar app, **Confirmed** (same OAuth flow as AI clients) | The app is an OAuth 2.1 client of the function: a one-time browser sign-in with PKCE and a loopback redirect (RFC 8252). The function's refresh token is stored in the Keychain. tRPC calls carry the access token | The function's owner check; per-client revocation in `oauthClients` |
| Daemon → Firestore | The owner | The app trades its access token at `/firebase-token` for a Firebase custom token, then calls `signInWithCustomToken`. Setup grants the function the Service Account Token Creator role | **Firestore Security Rules** (owner UID only, read-only, outbox only) |
| Daemon → Apple | Local macOS user | Full Disk Access on the menu-bar `.app`, Automation permission for Messages.app, and Accessibility for the new-recipient fallback | macOS TCC |
| Agent → send | — | No recipient or volume restriction. `senderTrusted` tells skills when they may auto-respond; skills own approval | Client skills; the global pause switch in the function and daemon |

## 4. Testing Strategy

**Approach**: Confidence matters most in three places: decoding `chat.db` correctly, never sending to the wrong person or sending twice, and the OAuth lock. Most logic sits behind adapters (Apple, Firestore, model CLI) and gets unit tests with fakes. The few behaviours that only exist in real services get small, targeted integration tests.

- **Decoding and sync unit tests**:
  - **Tool / method**: Vitest with fixture `chat.db` files covering long messages, edits and unsends, tapbacks, threads and group chats. Port the cases from the plugin's Python tests.
  - **Scope**: Ingest fidelity and idempotent re-sync, a D01 success signal.
- **Send state machine tests**:
  - **Tool / method**: Vitest with a fake AppleScript sender and fake timers.
  - **Scope**: claim → sending → confirm, crash recovery of stuck items, matching sent rows, retry with backoff, switching to SMS after N attempts, the new-recipient fallback, late scheduled sends, and the pause flag.
- **MCP contract tests**:
  - **Tool / method**: The MCP TypeScript SDK client over an in-memory transport, against the server with a fake store.
  - **Scope**: Tool schemas and descriptions, error shapes, and `senderTrusted` annotation.
- **Firestore integration tests**:
  - **Tool / method**: The Firestore emulator (`@firebase/rules-unit-testing`) for Core operations, the `onSnapshot` outbox listener, transactions, and **Security Rules** (the owner is allowed, everyone else is denied). A disposable real Enterprise dev project for Pipeline `search()`, which the emulator does not support.
  - **Scope**: Queries, indexes and realtime claim behaviour.
- **Auth tests**:
  - **Tool / method**: Integration tests against the deployed function, plus a manual run of the connector flow in at least one real MCP client.
  - **Scope**: Protected Resource Metadata discovery, DCR and CIMD, and rejection of any Google account other than the owner's.
- **End-to-end smoke test**:
  - **Tool / method**: The daemon's `doctor` command plus a scripted send to a test number on a real Mac.
  - **Scope**: FDA and Automation grants, ingest through search, and send through delivered status.

## 5. Open Questions

Items marked **(discuss)** need a conversation with the owner before the component designs start.

- [x] **Menu-bar shell** (owner, 2026-11-29): Electron, built from source. No signed releases.
- [x] **`chat.db` change detection** (F005, F006, 2026-12-01): Watches on `chat.db` and `chat.db-wal` with a safety poll and a wake trigger (F005) find new rows. A change cursor with a 24-hour overlap finds edits, unsends and receipts on rows already read (F006).
- [x] **Sleep behaviour** (owner, 2026-11-29; F025 implemented): A settings toggle holds a power assertion (`powerSaveBlocker`) while sends are pending. Off by default.
- [ ] **Real-Mac keep-awake check** (F025, owner-run): Tests drive `keep-awake.ts` on a stand-in blocker only. To check on a real Mac: with keep-awake on and a send pending, `pmset -g assertions` lists the app's `PreventUserIdleSystemSleep` assertion and the Mac does not idle-sleep; it is released once the send goes out or is cancelled, keep-awake is turned off, or the app leaves Linked. No real-Firebase check is needed for F025.
- [x] **Firebase sign-in on the function's domain** (F001, 2026-11-30): A Firebase Hosting rewrite (`<project>.web.app/**` → `api`) gives the function a domain root for OAuth discovery, and `web.app` is an authorized domain by default. See D04 §1.
- [x] **Node `search()` support** (F010, 2026-12-03): `@google-cloud/firestore` 9.4.1 (the copy firebase-admin 14.5.1 ships) exposes Pipeline `search()` and its expression helpers. `packages/function` depends on it directly as `^9.4.1` (owner: no special pin); the lockfile resolves the one 9.4.1 copy.
- [ ] **Real-Enterprise search verification** (F010, deferred by the owner 2026-12-03): Emulator tests use a mock engine (`message-search.ts`, emulator only). Still to prove on the real `bridge` database: the `text` and `displayName` search indexes deploy; `search()` → `where` filters (isOtp, chat, sender, date range) → `sort(sentAt desc)` → `limit` runs and returns the newest matches; whether the search stage applies its own default limit before the filters; and how raw query syntax (`OR`, a leading `-`, quotes) behaves.
- [ ] **Real-project setup guide run** (F026, owner-run): `docs/SETUP.md` is checked against the code (and `test/setup-guide.test.ts` checks the pnpm scripts, secret, database id and connector path it names), but no step has been run on a fresh project. Still to confirm by a new owner following the whole guide on a new project: the `gcloud services enable` list is enough (and nothing in it is unneeded); the first `firebase deploy --only firestore:indexes` on a fresh `bridge` database creates every index in `firestore.indexes.json`, the text-search ones included (with the Real-Enterprise search verification above); the `gcloud billing budgets create` command as written; and that the deploy, the Mac app build with `--target prod`, sign-in and an AI-client connection all work from the guide alone.
- [ ] **Per-owner config without source edits** (F026 decision, follow-up): the guide has a new owner edit `PROJECT_ID` and `WEB_CONFIG` in `packages/function/src/web-config.ts` and the `.firebaserc` default, because the function's consent page and the Mac app's build both read the web config from that module. The emulator suite stays pinned to the upstream project id (the root `package.json` `--project` and `web-config.ts`), so the README tells contributors to run `pnpm test` on unmodified values. Follow-up: read the owner's project and web config without editing source, and decouple the emulator project id from it. First confirm the suspected failure by running `pnpm test` with an edited `PROJECT_ID` (`singleProjectMode` with a `--project` that differs from the one the code expects).
- [ ] **Test files in production Hosting** (F026, follow-up): every owner deploy publishes `hosting/` as is, so `hosting/spike-client.json` and `hosting/emulator-test/*` are served from the owner's `<project>.web.app`. Split them out of `hosting/` or exclude them from the production deploy.
- [ ] **Real-Mac tray popover pass** (F017, owner-run): Automated tests drive the popover's main-side controller and the Pending Sends panel on stand-ins; no test loads the renderer (no DOM harness) or a real `BrowserWindow`. To check on a real Mac: the window opens under the menu-bar icon from "Open Bridge Panel…", hides on blur and on Escape, and keeps an open Edit sheet and its draft across a hide; drafts survive a failed refresh and sign-out, an untouched open/close keeps no draft, and live updates never close an open sheet; the keyboard model (roving tablist, Cmd+1..8, Escape order, focus return) and visible focus in light and dark mode; VoiceOver reads the `role="status"` footer. F021 adds the Send History panel to the same pass: rows, status marks (sent, delivered, failed, cancelled with the open ones) and the failed/retrying scan cue in light and dark mode, the Details disclosure (keyboard, `aria-expanded`, focus kept across live updates), and the Connected apps id shown in the trace matching the menu's. F018 adds the Trusted People panel to the same pass: its Add/Edit sheet (labels, Enter to save, Escape keeping the draft), the remove alert's safe default (Keep), focus moving to the panel heading after a removal (and after a Pending Sends cancel), and its use of the shell's shared `Popover.ui` parts and `panel-` rules (the destructive button and alert width now shared with Pending Sends, whose look must be unchanged).
- [ ] **Real-client skills check** (F022, owner-run): Emulator tests list and read the three skills with the SDK's skills client in both protocol eras, and check the tool descriptions carry the same rules. Still to confirm against the deployed bridge: a real skills-capable client (e.g. Claude.ai or Claude Code) discovers `imessage-confirm-before-send`, `imessage-trusted-people` and `imessage-action-items`, loads them, and follows them (previews a text and waits before `send_text`; keeps the `messages_since` cursor between runs). Host support for the extension is still rolling out, so a client may show only the tool descriptions.
- [ ] **Real-Firebase trusted list check** (F018, owner-run): Emulator tests cover the list, its Mac-app-only writes and `senderTrusted` on every message read. Still to confirm against the deployed bridge: a real connector (e.g. Claude.ai) sees `list_trusted_people` and no tool that writes the list, and messages from a real chat.db sender handle (as macOS stores it) match a trusted entry by its last 10 digits.
- [ ] **Real-Mac pause pass** (F019, owner-run): Automated tests drive the menu template and the app core on the emulator with a fake `osascript`. To check on a real Mac: the "Pause All Sends" checkbox's look and toggle in the real menu bar, and a real Messages send held across a pause and released on resume.
- [ ] **Real-Mac status and badge pass** (F023, owner-run): Automated tests drive the menu template, the core's status and the popover's controller with the real Send History and Status panels on stand-ins; no test loads the renderer or a real `BrowserWindow`. To check on a real Mac: the attention icon and tooltip in the real menu bar for a sync error and a failed send, and each clearing; the status section's lines; "A send failed — Show in History…" opening the popover on the History tab with focus on it; VoiceOver hearing the footer announcements (a source turning on, sync recovering, pause and resume); the History panel's seen detection on a real show and hide (`visibilitychange` in a hidden `BrowserWindow`, the tab's `hidden` change); the Status tab's look in light and dark mode; and the app staying in the menu bar after its windows close.
- [ ] **Real-Mac permissions pass** (F024, owner-run): Automated tests drive `permissions.ts` and the Permissions panel's controller on stand-ins (a fixture chat.db or a stand-in answer for Full Disk Access, a stand-in for `isTrustedAccessibilityClient`, a fake `osascript` for Automation); no test reads the real TCC state, runs the real probe script or opens System Settings. To check on a real Mac: each probe's answer for each real TCC state (Full Disk Access on and off, Automation allowed, denied and never asked, Accessibility on and off); the three `x-apple.systempreferences:` links opening the right panes on the current macOS; the rebuild flow (after `build:app` again, the panel shows "This app was rebuilt" for the permissions macOS took away, and the build id changing matches macOS seeing a new signature); the Automation probe's prompt behaviour (an explicit check with Messages open and Automation never asked shows macOS's consent prompt once; the probe script compiles without launching Messages); `isTrustedAccessibilityClient(false)` never prompting; and the badge appearing within a minute of revoking a permission in System Settings. Residual risk: a `tccutil reset` while the app runs, with Automation seen granted, turns Automation back to undecided, so the next background probe could show the consent prompt.
- [ ] **Real-Mac health check pass** (F027, owner-run): Automated tests drive `health-check.ts` and the Health Check panel's controller on the emulator bridge with a fake `osascript` and a fixture chat.db (and core stand-ins for the signed-out, outage and API-mismatch states); no test sends a real text or loads the renderer. To check on a real Mac, in production: choose "Run Health Check…" from the menu, enter your own phone number or email and run it; the sheet shows that handle and the exact text before sending; one text arrives at your handle and every step passes within the bounded waits (check the real times for sent, cloud copy, the production Pipeline search finding the token, and the delivery receipt for a send to your own handle over iMessage, which may differ from the emulator). Also: "Run Health Check…" in the signed-out, signing-in and outage menus opens the popover on the Health tab, and the Permissions tab is reachable from it; a run with no handle sends nothing; with Pause All Sends on, nothing is queued; the panel's look, the confirm sheet (Enter, Escape, focus return) and the two footer announcements in light and dark mode. Residual risk: a send to a handle reachable only over SMS may never report delivery, so the Delivered step fails with its hint even though the text arrived.
- [ ] **Keep-awake while paused** (F019 with F025, owner decision): with `keepAwakeWhileSending` on, the Mac stays awake while any request is open, including through a long pause with queued requests. Confirm whether a pause should release the keep-awake hold.
- [ ] **Real-Mac send verification** (F012, owner-run): Automated tests only use a fake `osascript` runner. To send one real text through the same core code (target resolution, AppleScript with `--` before the argv, chat.db confirmation), run `pnpm --dir packages/daemon send:real -- --to <handle or chatGuid> --text <text> --yes`. It refuses without `--yes`, and it never talks to the bridge. Still to record from a real run: the chat GUID prefix on the current macOS, a send to an existing chat, and a send to a handle with no chat (the participant method). F014 adds `--method chat|participant|ui` to force a method. Still to confirm with `--method ui`: that Messages accepts the new-conversation URL (`imessage:+1555…?body=…` and `sms:`, with `+` and `@` literal and the body percent-encoded); that `ioreg`'s `CGSSessionScreenIsLocked` reports a locked screen on the current macOS (an unreadable answer counts as unlocked); and the assistive-access error codes. Residual risk of the ui method: it presses Return in whatever Messages compose window has focus, so a URL that Messages misreads could send a draft that was already there.
- [x] **OAuth facade details** (F001, 2026-11-30): The SDK auth router works on a stateless function, with DCR clients in Firestore and JWT codes and tokens. SDK 1.32.2 has no server-side CIMD support, so the function fetches CIMD documents itself. Claude.ai connects through CIMD. Gaps and the v2 SDK move are in D04 §6.
- [x] **Decoder port** (F005, 2026-12-01): The `attributedBody` decoder is ported from the iphone plugin into the daemon (`attributed-body.ts`), covering the common single-string case.
