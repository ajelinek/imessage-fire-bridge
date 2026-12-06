# D05 — Frontend Architecture

**Last updated**: 2026-12-05
**Inputs**: [D01](D01-project-overview.md), [D02](D02-system-architecture.md), [D04](D04-backend-architecture.md), spikes F000 (Electron echo app) and F001 (OAuth daemon CLI), see [F000](../features/F000-firebase-tech-spike/overview.md) and [F001](../features/F001-mcp-oauth-spike/overview.md)
**Scope**: The two user-facing surfaces: the Electron menu-bar app and the `/authorize` sign-in page the function serves. AI clients (Claude and others) are external; their contract is D04. Visual direction (D06) and the page inventory (D07) don't exist yet. Spike code shows the patterns; everything not marked **Proven** is proposed.

## 1. Frontend Structure & Rendering

**Governing conventions**: D02 (Electron, built from source; TypeScript; the `pnpm` monorepo with `packages/daemon` and `packages/function`; `packages/shared` is deferred to F005/F012) and D04 (backend contracts and security). There's no `AGENTS.md` yet, and no conflicts were found.

- **Menu-bar app (Electron)**:
  - The main process is the daemon (D02). It does all network, Firebase, Keychain, `chat.db` and AppleScript work.
  - The renderer only displays state and sends user intents. It gets them through a `contextBridge` API in the preload script, with `contextIsolation: true` and `nodeIntegration: false`. **Proven** in the F000 echo app.
  - The window is a tray popover, not a routed app. There is no client-side router. In F003 the native tray menu (Electron `Tray` + `Menu`, no window) is the whole status and action surface; F008 added a small Captioning window.
  - **Tray popover (built, F017)**: a frameless 520x580 window under the tray icon, opened by the Linked menu's "Open Bridge Panel…" (right after the "Bridge: <host>" line), hidden when it loses focus or on Escape, its page kept while hidden. It hosts panels: Pending Sends (F017), Send History (F021, built: read-only, the bridge's most recent sends), Trusted People (F018, built: the people agents may act for without asking), Settings (F025), Status (F023) and Permissions (F024, built). The structure is flat, beside the Captioning window's:
    - `src/popover-window.ts`: the main-side controller (no Electron in it; `main.ts` gives it the real window and `ipcMain`). It keeps the latest snapshot of each panel's channel, replays every channel on each page load, handles each panel's intents once, and refuses any intent from another sender (or whose handler fails) with a fixed answer.
    - `src/<panel>-panel.ts` (F017: `src/pending-sends-panel.ts`): one module per panel, exporting a `PopoverPanel` (snapshot channel, intent handlers, `start(publish)`, `opened()`) and its channel constants. Pending Sends refetches the bridge's own list (`outbox.listPending`) on open, on every outbox change and on becoming linked, and sends edits and cancels through `BridgeApp.callBridge`. F021: `src/send-history-panel.ts` (Send History, `outbox.history`'s first page; refresh is its one intent). F025's `src/settings-panel.ts` reads the bridge's settings (`settings.get`, with `PHONE_REGIONS`' codes and calling codes) on becoming linked, on open, on Try Again and after each save, sends saves (`settings.update`, only the fields given, shape-checked first), and turns keep-awake (`src/keep-awake.ts`) on or off from each loaded snapshot. The refetching they all share (linked tracking, at most one fetch plus one pending re-fetch, the notLinked / loading / failed / loaded snapshot; Settings opts out of the outbox-change refetch), a change through the bridge (not linked, refusal and unreachable lines, then a refetch) and the page input's shape checks live once in `src/bridge-list-feed.ts`; each panel gives it its own bridge call, fixed failure message and intents. F018: `src/trusted-people-panel.ts` (Trusted People, with `renderer/panels/trusted-people.js` and `.css`, order 40) is a fourth feed: `trusted.list` on becoming linked, on open, on Try Again and after every change, opting out of the outbox-change refetch like Settings; it sends add, update and remove (`trusted.*`, Mac-app only on the bridge) through the feed's change, with fixed refusal lines by HTTP status (400, 404, 409, 412). F019: Pending Sends' feed call adds `paused` (the core's `sendPause`, true only when known paused) to each loaded list, and every change of the pause asks the feed to refresh; the renderer shows the paused notice between the shared list view's heading and its grouped box.
    - `src/popover-preload.cts`: the sandboxed preload, with a `PANELS` table of each panel's channels.
    - `renderer/popover.html`, `popover.css`, `popover.js`: the shell (toolbar of panel tabs, the selected panel, a shared `role="status"` footer); `renderer/panels/<id>.js` and `.css`: each panel's own page code. F021: the parts every list panel shares live in the shell, `window.Popover.ui` (element builders, recipient label, a row's recipient and message lines, time formatting, the open statuses' words and marks, a status chip, and a list view: heading and count, grouped box, its states with Try Again, rows with focus kept by `data-focus-key`) and `popover.css`'s `panel-` rules; a panel's own files add only what is its own. F025 adds to them what the Settings and Pending Sends panels share: the state view the list view is built on (heading, grouped box, loading / not-linked / failed states), the sheet (a modal form: title, fields, notice and alert lines, Close and Save Changes) and its dialog lines, with their `panel-` rules (dialog, sheet width, title, label, input, notice, alert line, footer, default button). F018 adds to them what Trusted People shares with Pending Sends: a list view over any snapshot's items (its `items` option; sends when not given), the sheet's title answered so a panel can retitle it, `returnFocus` (to the opener by `data-focus-key`, or the panel heading when it is gone), and the `panel-alert` width and `panel-destructive` button; and, shared by Trusted People and Pending Sends on their second use, `field` (a labelled input), `alert` (a modal alertdialog: title, detail, dialog lines, Keep as the focused safe default that Escape also chooses, and a destructive action) and `showBlocked` (a dialog's notice, its action disabled while blocked or busy).
    - **Registration seam for a later panel**: (1) `src/<panel>-panel.ts` exporting its `PopoverPanel` and channel constants; (2) one entry in `main.ts`'s popover `panels` array; (3) one entry in `popover-preload.cts`'s `PANELS` table; (4) `renderer/panels/<id>.js` (+ `.css`) and one `<script src="panels/<id>.js" defer>` line in `renderer/popover.html`; (5) its own tests. No other shared file changes.
  - **Pause All Sends (built, F019)**: a native checkbox item "Pause All Sends" in the Linked menu, right after "Open Bridge Panel…", checked while sending is paused; choosing it asks the core for the opposite of the state shown (unknown counts as not paused), with no confirmation alert, and the menu is rebuilt either way so it always shows the real state. Outside Linked it is not offered. The Pending Sends panel's `loaded` snapshot carries `paused`, refreshed on every change of the paused state, and its page shows a read-only notice above the list while paused (§5).
  - **Menu-bar status and alerts (built, F023)**: the Linked menu's status section, after "Pause All Sends" (whose position, and "Open Bridge Panel…"'s, are unchanged): a separator, the disabled "Last synced <time>" (or "Not synced yet") and "<n> pending · <m> scheduled" lines, then one line per active attention source in order (sync error, disabled; failed send, "A send failed — Show in History…", enabled). Its items and copy live in `src/status-menu.ts` (as `cloud-copy-menu.ts` is for its section), reusing `menu.ts`'s `menuDates`; `menu.ts` places it, shows the attention icon while any source is active (or a rebuild is recommended) and builds the tooltip parts. `menuSectionsFor(core, clock)` in `menu.ts` is the one builder of the menu's sections, used by `main.ts`'s `showMenu` and the tests' `menu-support.ts`. `MenuIntents.openPopover(panelId?)`: the failed-send line opens the popover on `send-history` (`SEND_HISTORY_PANEL_ID`). `PopoverWindow.open(panelId?)` sends the page one select message on `popover:select` (`POPOVER_SELECT_CHANNEL`) once it is ready, never replayed on a reload; the preload's `window.popover.onSelect(callback)` hands it to the shell, whose `shell.select(id)` selects and focuses that tab (an unknown id is ignored). The Status panel (`src/status-panel.ts`, `renderer/panels/status.js` and `.css`) is a fifth panel through the registration seam below, but not a feed: it makes no bridge call and has no intents; its snapshot (`status:snapshot`) is `{ state: 'notLinked' }` or `{ state: 'loaded', lastSyncAt (ISO or null), pending, scheduled, paused (or null), attention }`, published at start and on every change of the status. Send History gains a `seen` intent (`send-history:seen`, `{ through: <ISO> }`, shape-checked) and its feed hands each loaded page to the core's failed sends.
  - **Permissions check (built, F024)**: a lost permission is the status section's first attention line, "A permission was lost — Check Permissions…" (enabled), which opens the popover on `permissions` (`PERMISSIONS_PANEL_ID`). The Permissions panel (`src/permissions-panel.ts`, `renderer/panels/permissions.js` and `.css`, order 110, after Status) is a sixth panel through the registration seam below, not a feed: it makes no bridge call and works in every app state. Its snapshot (`permissions:snapshot`) is `{ state: 'loaded', checkedAt (ISO or null), checking, rebuilt, permissions: [{ id: 'fullDiskAccess' | 'automation' | 'accessibility', status: 'granted' | 'missing' | 'unknown', regrant }] }` in that order (`rebuilt`: any `regrant`), published at start and on every change of the core's `permissions` (§3). The popover opening runs an explicit check; its intents are `check` (`permissions:check`, Check Again) and `openSettings` (`permissions:open-settings`, `{ id }`): only the three ids, each opening its fixed `x-apple.systempreferences:` pane through the opener `main.ts` gives it (`shell.openExternal`); an unknown id or malformed input throws, so the controller answers `INTENT_REFUSED`, and nothing opens.
  - Both windows share one hardening helper in `main.ts`: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `will-navigate` prevented, `window.open` denied, and a page CSP of `default-src 'none'; script-src 'self'; style-src 'self'`.
- **`/authorize` page (function-served)**:
  - Server-rendered HTML from `oauth.ts` (D04), with one inline module script.
  - It loads the Firebase Auth JS SDK from the gstatic CDN, at the version pinned in `web-config.ts`, runs the Google popup, and posts the ID token to `/authorize-complete`. **Proven** (F001).
  - It has no framework and no build step, which keeps the consent surface small and auditable.

### Project Folder Structure

Proposed. Paths follow D02's monorepo.

```text
packages/
  daemon/                    Electron menu-bar app
    src/main/                main process = the daemon
      auth/                  OAuth client (DCR/CIMD, PKCE, loopback), token store, /firebase-token exchange
      api/                   tRPC client (all reads and writes)
      outbox/                onSnapshot listener and the local scheduler
      apple/                 chat.db reader and AppleScript sender (narrow adapters, D02)
      ipc.ts                 the only place that sends state to the renderer
    src/preload/             contextBridge API (CommonJS, because sandboxed preloads can't be ESM)
    src/renderer/            tray UI: display state, emit intents, no Node or Firebase access
    test/
  function/
    src/oauth/               authorize page template and its inline script (D04 owns the endpoint)
  shared/                    deferred to F005/F012: types and zod schemas shared by daemon and function (until then the API contract is a leaf module in function/src)
```

## 2. Component Boundaries & Core Rules

### Main process (`daemon/src/main`)

- **Responsibility**: Every external call (function, Firestore, Keychain, Apple) and all daemon state. It publishes snapshots to the renderer over named IPC channels, and replays the latest snapshot per channel when the window reloads. **Proven** in the echo app.
- **Boundary**: Never trusts renderer input as authority. An intent like "pause sends" becomes a tRPC call, and the function enforces it.

### Preload (`daemon/src/preload`)

- **Responsibility**: A small, typed bridge: `on<Channel>(callback)` for state and one function per user intent. The popover's preload (F017) exposes `window.popover.<panel>.onSnapshot(callback)` and one function per intent per panel (Pending Sends: `edit`, `cancel`, `refresh`; F021 Send History: `refresh`; F025 Settings: `save`, `refresh`; F018 Trusted People: `add`, `update`, `remove`, `refresh`), plus the shell's `window.popover.hide()`. A sandboxed preload can require no app module, so it names each panel's channels again; `test/popover-window.test.ts` checks they match the panel module's (F018: `test/trusted-people-panel.test.ts` checks Trusted People's entry).
- **Boundary**: Exposes no `ipcRenderer`, Node API or secrets to the page.

### Renderer (`daemon/src/renderer`)

- **Responsibility**: Display state (status, pending and scheduled sends, sign-in, pause, trusted list, doctor) and badges (D02).
- **Boundary**: No network calls, no Firebase SDK, no tokens. The CSP allows nothing remote (`default-src 'none'`, as in the echo app).

### Core Rules

- **Imports and dependencies**:
  - The renderer imports only from `shared` types and its own folder.
  - The main process imports `shared` and its adapters.
  - The function never imports from `daemon`.
  - Message bodies and handles are never logged (D03).
- **Reuse and ownership**:
  - Request and response shapes come from `shared` and tRPC inference. They are never redeclared in the app.
  - Phone normalization lives in one function (D03 rule 5: `api-contract.ts`'s `normalizeRecipient` and `PHONE_REGIONS` until `shared` exists, F025).

## 3. State Ownership

### Auth session

- **Owner & mechanism**:
  - The main process runs the OAuth native-app flow. It registers through DCR, or through CIMD with a hosted metadata document, then uses PKCE and an RFC 8252 loopback redirect on a port the OS assigns.
  - It stores the client registration and tokens in the macOS Keychain through `/usr/bin/security -i`, with the command and the hex-encoded value (`-X`) on stdin (D02).
  - Putting the command and value on stdin keeps them off the process list, which the spike CLI's argv use did not. The item's ACL trusts `/usr/bin/security`, so a same-user process can read it through that tool without a prompt: an accepted risk for a single-owner Mac.
- **Lifetime**:
  - A refresh token lasts 30 days and rotates on every refresh (D04). A new start reuses it without a browser. **Proven** (F001).
  - A refresh failing with `invalid_grant` means the user was disabled or deleted, or the client was revoked. The app clears the stored tokens and shows "Sign in".

### Firestore listener session

- **Owner & mechanism**:
  - The main process trades a fresh access token at `/firebase-token` for a custom token, calls `signInWithCustomToken`, then opens `onSnapshot` on the outbox. **Proven** (F001).
  - The Firebase SDK refreshes its own ID token from then on, and the custom claim carries across that refresh (an F000 prod check that's still open).
- **Lifetime**:
  - The listener lives as long as the app.
  - On a listener error, it resubscribes a limited number of times and keeps the last error visible.
  - Firebase Auth persistence in Node is in-memory, so each start repeats the `/firebase-token` exchange. That's fine, because the Keychain refresh token makes it silent.

### Send pause (F019)

- **Owner & mechanism**: `src/send-pause.ts` (`SendPause`) is the Mac app's single owner of the paused state; `BridgeApp` exposes it as `sendPause`. Its value is `true`, `false` or `undefined` (not known: unlinked, or not fetched yet). It is read from the bridge (`settings.sendsPaused`) on becoming Linked, set through `settings.setSendsPaused` (adopting the bridge's answer; a failure leaves it unchanged), learned from a claim the bridge answered paused, and cleared on leaving Linked. Listeners (the menu, the Pending Sends panel, the sender's resume) hear every change; later features (F023 status and badges) read it here.

### Status and badges (F023)

- **Owner & mechanism**: `src/status-view.ts` derives the status and holds no state: `statusView(core)` (undefined unless linked) reads the link's open requests for the counts (every open request, unpaged and live; not the Pending Sends panel's `outbox.listPending`, which is paged and refetched), `sendPause` for paused, the sync's health and the failed sends; `attentionOf(core)` gives the active sources in order; `onStatusViewChange(core, listener)` subscribes to every input (status, outbox changes, pause, sync health, failed sends). The only new state owners are `src/sync-health.ts` (`SyncHealth`, run by `MessageSync`: the last confirmed pass's end and the persistent-failure timer; `LinkedSync.health` and `onHealth`, cleared when the sync stops; `BridgeApp.syncHealth` and `onSyncHealth`) and `src/failed-sends.ts` (`FailedSends`, `BridgeApp.failedSends`: the newest history page observed and the acknowledgment kept in `failed-sends.json`). The menu, its icon and tooltip and the Status panel all read the same derivation.
- **Attention-source seam (used by F024)**: a new source adds (1) its variant to `AttentionSource` in `status-view.ts`, in order; (2) its line in `attentionOf`; (3) its subscription in `onStatusViewChange`; (4) its menu line and tooltip phrase in `status-menu.ts`'s `SOURCE_COPY`; (5) its row and announcements in `renderer/panels/status.js`'s `SOURCES`, whose action names the tab it selects (`target`). F024's `permissionLost` joined first through all five.
- **Lifetime**: the health and the failed-send page are memory only and reset with each sync and each fetch; only the acknowledgment persists, per bridge.

### Permissions (F024)

- **Owner & mechanism**: `src/permissions.ts` (`PermissionCheck`) is the Mac app's single owner of what macOS allows it; `BridgeApp` exposes it as `permissions`, built from `AppOptions.permissions` (the probes, the poll, the build id and the data folder; inert when omitted, so tests that don't pass it see every permission unknown and none lost). It holds each permission's status (`granted`, `missing`, `unknown`), when the last check finished, whether one runs, which missing permissions were last seen granted under another build (`regrant`) and `lost` (a permission seen granted in this run is now missing), with `onChange` listeners like `FailedSends`. `check(explicit)` runs the probes (D02 §2); the background poll runs from `BridgeApp.start()` until `stop()`, in every app state. `lost` feeds the attention seam above; the Permissions panel reads the rest.
- **Lifetime**: statuses and `lost` are memory only, per run; only the build id each permission was last seen granted under persists, in `permissions.json` in the app's data folder (nothing when the app has no build id).

### UI state

- **Owner & mechanism**: The latest snapshot per IPC channel, held in the main process and pushed to the renderer. Renderer-only state (open panels, form drafts) stays in the renderer.
- **Lifetime**: Not persisted. Settings and the trusted list live in Firestore and are written through tRPC.

## 4. Data & Backend Integration

- **Data flow**:
  - Every read that isn't an event, and every write, goes through tRPC with the bearer access token (D04). The exception until the router lands (F005/F012) is F004's connected-apps list and revoke: two REST calls (`GET /connected-apps`, `POST /connected-apps/revoke`) with the same bearer and API version, folded into tRPC later.
  - Firestore is read directly only by the outbox listener, under Security Rules.
- **Access and safety**:
  - No service-account keys and no signing keys on the Mac.
  - The `/authorize` page holds no secrets. Its pending request is a signed, short-lived JWT, and it shows the client name and redirect host before sign-in (D04).
  - The function serves the Firebase web config, which is public by design.
- **User-facing states**:
  - The main process maps failures to status the renderer shows: sign-in needed, function unreachable, an incompatible `apiVersion`, a lost macOS permission, a failed send.
  - The `/authorize` page shows sign-in errors inline. With sign-up disabled, a second Google account shows `auth/admin-restricted-operation`.
- **Real time**: The outbox listener is the only realtime path (D02). A later owner-signed-in view can `onSnapshot` new messages the same way, with no change to this pattern.

## 5. Styling & Accessibility

- **Styling**:
  - Both surfaces are small and plain. The `/authorize` page (`packages/function/src/oauth/consent-page.ts`) carries its styles in an inline `<style>` block, which is fine because it stays a single self-contained page.
  - **Tray popover, "Settings Pane" (F017, decided 2026-12-05)**: modeled on macOS System Settings. A fixed 64px toolbar of icon tabs (an inline 20px SVG glyph over an 11px label, at least 52px wide, wrapping only when too many), the selected panel's body (the only part that scrolls), and a 32px status footer. Rows sit in a grouped inset list; editing opens a modal sheet (`<dialog>`), and a destructive change asks first in an alert-style dialog whose default is the safe choice. Status marks are a shape plus a word, never colour alone, and "Loading…" shows only after 300 ms. An unsaved edit draft is kept per request until it is saved or the request leaves the list, whatever closes the sheet; a live update never re-renders or closes an open dialog, and instead disables its action with a notice. F019 adds the Pending Sends panel's paused notice in the same style: an inset group row above the list with a shape mark (two vertical bars, aria-hidden) and words, never colour alone, in `--warning`: "Sending is paused" and "These requests wait. Nothing is sent until you turn off Pause All Sends in the menu bar menu." It is not a control, uses `role="note"` (not a live region), and updates in place, never closing an open dialog. Tokens reuse the Captioning window's values (`--text`, `--muted`, `--border`, `--focus` as `--accent`, `--error`) and add `--window-bg`, `--group-bg`, `--separator`, `--tab-selected`, `--warning`, `--success` and `--backdrop`, in light and dark.
  - **Send History, "Ledger Rows with Inline Trace" (F021, decided 2026-12-05)**: the same grouped rows as Pending Sends (shared `panel-` rules) under a "History" tab (order 20, a clock-with-return-arrow glyph): recipient, a one-line text, then a muted line of status chip · when (created: "3:42 PM" today, "Tue 3:42 PM" this week, else "Dec 1, 3:42 PM", in a `<time>` with the full date as its title; scheduled: "for" its local time in its own zone) · "by" the requesting app (its name, "Unknown app · a1b2c3", or "(revoked)"; full id in the title). Finished statuses add their own marks (sent a ring, delivered a dot, failed a cross, cancelled a dash); a failed row adds an error reason line and a retrying one a warning line, each with an inset 3px left scan cue. A "Details" button (`aria-expanded`, labelled "Details, {recipient}, {status}") discloses the trace in place: Created, Sent and Delivered when reached, Scheduled, App (name, Revoked, full id selectable to match the Connected apps menu), and the attempts ("#2 · 3:41:07 PM · SMS · participant · Error: send_error"; never a body). The heading is "Send History" with its count and failure summary ("50+ · 2 failed, 1 retrying"). No filter, no day grouping, no dialogs; empty "No sends yet", failed "Couldn't load send history" with Try Again, and "Showing the 50 most recent sends." when more exist. History-only classes use `sh-`.
  - **Status, "Menu Lines, Footer Voice" (F023, decided 2026-12-05)**: the fifth tab, "Status", with a 20px pulse-line glyph in the tabs' stroke style; it sorts after Settings, so Cmd+1 to Cmd+4 are unchanged and Status is Cmd+5. Heading "Status" (no count). A group of label/value rows like Settings' read-only rows: "Last sync" ("3:42 PM" today, else "Dec 4, 3:42 PM", in a `<time>` with the full date as its title; "Not yet"), "Pending", "Scheduled", "Sending" ("On", "Paused" in `--warning`, or "Not known yet"). Then "Needs Attention", always present: "Nothing needs attention" (muted), or a row per source: sync error (the shared triangle mark, "Messages aren’t syncing", "No confirmed sync since 3:41 PM. Retrying on its own."), failed send (the cross mark, "A send failed", "See the reason in History. This clears once you’ve seen it there.", and a "Show in History" button that selects the History tab). Outside Linked, the shared not-linked state. History's failed cross moved to `popover.css` as `panel-mark-failed` on this second use. Status-only classes use `stat-`. No new tokens. F024 adds the first source row: a lost permission (the cross mark, "A permission was lost", "macOS no longer allows something the bridge needs.", and a "Show Permissions" button that selects the Permissions tab), announced "Needs attention: a permission was lost." (as an error) and "Permissions are back."
  - **Permissions (F024)**: the last tab, "Permissions", with a 20px shield glyph in the tabs' stroke style; order 110, after Status, so Cmd+1 to Cmd+5 are unchanged and Permissions is Cmd+6. Heading "Permissions". When rebuilt, an inset note row like the paused notice (`role="note"`, the shared warning triangle as its aria-hidden shape, in `--warning`): "This app was rebuilt" / "macOS ties permissions to the app’s signature, so allow the rebuilt app again in each pane below." Then one grouped row per permission: its name ("Full Disk Access", "Automation for Messages", "Accessibility"), a shape-and-word chip (Allowed: a filled dot, `perm-mark-allowed`; Not allowed: the shared cross; Not checked yet: the shared hollow ring), and, when not allowed, a one-line reason ("Needed to read your messages and contact names."; "Needed to send texts through Messages."; "Needed only to start a new conversation when a text to someone new fails."), "Allowed for an earlier build of this app; allow it again." for a regrant row, and for unknown Automation "Open Messages, then choose Check Again. If macOS asks to let iMessage Fire Bridge control Messages, choose Allow." Missing and unknown rows have "Open System Settings" (its accessible name includes the permission). Under the group, "Checked 3:42 PM" (a `<time>`) or "Not checked yet", and "Check Again", `aria-disabled` while a check runs so it keeps focus. Focus on a row's button is kept across re-renders by `data-focus-key`. It announces nothing itself. Permissions-only classes use `perm-`. No new tokens.
  - **Status announcements (F023)**: the shell footer's `role="status"` line is the only live region; the Status panel's script listens to its snapshots whatever tab is shown and announces a change between two consecutive loaded snapshots, several in one line joined by a space, sources in order and the pause last: "Needs attention: a send failed." and "Needs attention: messages aren’t syncing." (as errors), "Messages are syncing again.", "Sending is paused.", "Sending resumed." It never announces the first snapshot after a page load, a last-sync or count change, a failed send clearing, a change to or from not known, or entering or leaving Linked.
- **Accessibility**: Not confirmed as a target. As a baseline:
  - Semantic controls.
  - A `role="status"` region for sign-in and status messages (as the `/authorize` page does).
  - Full keyboard use of the tray window.
  - Visible focus.
  - Tray popover (F017): the tablist is one tab stop (arrows, Home and End; Cmd+1 to Cmd+8 select a tab); every field has a label; Enter submits the sheet and Cmd+Enter saves from the message field; Escape closes the open dialog (keeping its draft) or else hides the window; focus returns to the button that opened a dialog, or to the panel heading when its row is gone.
  - **Settings panel (F025, decided 2026-12-05: "grouped values, edit a group in a sheet, toggle single values in place")**: three groups, each a title row, a group box and a one-line footnote saying when a change applies. General: "Default phone region" (a `<select>` of the snapshot's regions, named by `Intl.DisplayNames` plus the calling code, sorted by name; applies to new sends) and "Keep the Mac awake while sends are pending" (a `role="switch"` checkbox whose whole row is its label), both saved in place on change. Sending Attempts (retry limit, switch to SMS after; applies to sends created after the save) and Retry Waits (first and longest wait, with plain words such as "(1 hour)" from 60 s; applies from each pending send's next retry) show read-only values and an Edit… button that opens a sheet holding the group's two fields, saved together so the bridge checks the pair. A blank or non-whole number is refused locally; every refused field gets its reason line (`aria-describedby`), `aria-invalid` and focus (the first, in order); a refusal with no field in the sheet goes to its `role="alert"` line; editing either field of the pair clears both reasons. An in-place refusal reverts the control, shows its reason under the row and announces it on the footer. Each sheet keeps its unsaved draft however it closes until saved; a live snapshot never overwrites or closes an open sheet, and outside Linked its Save is disabled with a notice. No new tokens.

## 6. Frontend Verification

- **Main-process logic**:
  - **Tool / method**: Vitest with fakes for Keychain, tRPC and Firestore (D02).
  - **Scope**: Token refresh and the `invalid_grant` path, the `/firebase-token` exchange, listener resubscribe, and IPC snapshot replay (F017: `packages/daemon/test/popover-window.test.ts` covers the popover's replay on every page load and its intent routing; `packages/daemon/test/pending-sends-panel.test.ts` covers the Pending Sends panel end to end on the emulator bridge; F021: `packages/daemon/test/send-history-panel.test.ts` covers the Send History panel the same way, and its preload channels; F025's `settings-panel.test.ts` the Settings panel and `keep-awake.test.ts` keep-awake on a stand-in blocker; F018: `packages/daemon/test/trusted-people-panel.test.ts` covers the Trusted People panel the same way; F023: `packages/daemon/test/status.test.ts` covers the menu's status section, both attention sources raising and clearing, the acknowledgment across a restart and the Status panel's snapshots on the emulator bridge, `menu.test.ts` the status section's dates, icon and tooltip, and `popover-window.test.ts` the one-shot select; F024: `packages/daemon/test/permissions.test.ts` covers the permissions check on a fake macOS, the Automation probe's outcomes and background guard, the rebuild note, the Permissions panel's snapshot and intents, and the permission-lost badge in the menu and the Status panel on the emulator bridge, and `build.test.ts` the build id). The renderer's announcements, History's seen detection and the Status and Permissions pages have no DOM harness: their snapshot contracts are tested, and D02's real-Mac pass covers the rest.
- **OAuth flow end to end**:
  - **Tool / method**: The emulator suite through the Hosting emulator (`packages/function/test/oauth.test.ts`), plus a manual production run of the daemon CLI or app with Claude.ai (D04).
  - **Scope**: Discovery, registration, PKCE, refresh, and the consent page with real Google sign-in.
- **Electron security settings**:
  - **Tool / method**: Review checklist (no automated check yet).
  - **Scope**: Context isolation, no Node integration, renderer CSP, and preload exposing only typed functions.

## 7. Open Questions

- [x] **Renderer framework** (F017, 2026-12-05): plain HTML and plain JS with no build step, as F008's Captioning window. Each popover panel is one classic deferred script (an IIFE) that registers on the one shared registry the shell defines (`window.Popover.addPanel`), with panel-prefixed CSS classes and no other globals. No new dependency and no second browser tsconfig; main re-checks every intent, so typed renderer code would buy little.
- [x] **Keychain library** (F003, 2026-11-30): The built-in `/usr/bin/security` tool through stdin, with a hex-encoded value. No new dependency, and it adapts the spike code. Accepted risk: the item's ACL trusts `/usr/bin/security`, so any same-user process can read it through that tool without a prompt. Narrowing it with `-T <app path>` would bring back a prompt after every rebuild.
- [ ] **Daemon registration**: DCR, the default, or a CIMD document hosted on the owner's Hosting site. DCR is proven for the daemon. The function's CIMD path is proven with Claude.ai, but the daemon's `--cimd` run hasn't happened yet. CIMD avoids a DCR record per install, but ties the client to the deployed site.
- [ ] **Custom claim across refresh**: Confirm with a run longer than an hour that the `owner` claim survives the Firebase ID-token refresh (F000 check).
