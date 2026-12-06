# D05 — Frontend Architecture

**Last updated**: 2026-12-05
**Inputs**: [D01](D01-project-overview.md), [D02](D02-system-architecture.md), [D04](D04-backend-architecture.md), spikes F000 (Electron echo app) and F001 (OAuth daemon CLI), see [F000](../features/F000-firebase-tech-spike/overview.md) and [F001](../features/F001-mcp-oauth-spike/overview.md)
**Scope**: The two user-facing surfaces: the Electron menu-bar app and the `/authorize` sign-in page the function serves. AI clients (Claude and others) are external; their contract is D04. Visual direction (D06) and the page inventory (D07) don't exist yet. Spike code shows the patterns; everything not marked **Proven** is proposed.

## 1. Frontend Structure & Rendering

**Governing conventions**: D02 (Electron, built from source; TypeScript; the `pnpm` monorepo with `packages/daemon` and `packages/function`; `packages/shared` was not created: the daemon compiles the bridge's leaf modules `api-contract.ts`, `web-config.ts` and `local-time.ts` through `packages/daemon/tsconfig.build.json`, and imports the router's types from `packages/function/src`) and D04 (backend contracts and security). There's no `AGENTS.md` yet, and no conflicts were found.

- **Menu-bar app (Electron)**:
  - The main process is the daemon (D02). It does all network, Firebase, Keychain, `chat.db` and AppleScript work.
  - The renderer only displays state and sends user intents. It gets them through a `contextBridge` API in the preload script, with `contextIsolation: true` and `nodeIntegration: false`. **Proven** in the F000 echo app.
  - The window is a tray popover, not a routed app. There is no client-side router. In F003 the native tray menu (Electron `Tray` + `Menu`, no window) is the whole status and action surface; F008 added a small Captioning window (Off, Claude, Codex, OpenCode or a custom command).
  - **Tray popover (built, F017)**: a frameless 520x580 window under the tray icon, opened by the Linked menu's "Open Bridge Panel…" (right after the "Bridge: <host>" line), hidden when it loses focus or on Escape, its page kept while hidden. It hosts panels: Pending Sends (F017), Send History (F021, built: read-only, the bridge's most recent sends), Trusted People (F018, built: the people agents may act for without asking), Connected Apps (built: every app signed in to the bridge, revoked one at a time; it replaced the menu's Connected Apps section), Settings (F025) and Permissions (F024, built). The structure is flat, beside the Captioning window's:
    - `src/popover-window.ts`: the main-side controller (no Electron in it; `main.ts` gives it the real window and `ipcMain`). It keeps the latest snapshot of each panel's channel, replays every channel on each page load, handles each panel's intents once, and refuses any intent from another sender (or whose handler fails) with a fixed answer.
    - `src/<panel>-panel.ts` (F017: `src/pending-sends-panel.ts`): one module per panel, exporting a `PopoverPanel` (snapshot channel, intent handlers, `start(publish)`, `opened()`) and its channel constants. Pending Sends refetches the bridge's own list (`outbox.listPending`) on open, on every outbox change and on becoming linked, and sends edits and cancels through `BridgeApp.callBridge`. F021: `src/send-history-panel.ts` (Send History, `outbox.history`'s first page; refresh is its one intent). F025's `src/settings-panel.ts` reads the bridge's settings (`settings.get`, with `PHONE_REGIONS`' codes and calling codes) on becoming linked, on open, on Try Again and after each save, sends saves (`settings.update`, only the fields given, shape-checked first), and turns keep-awake (`src/keep-awake.ts`) on or off from each loaded snapshot. The refetching they all share (linked tracking, at most one fetch plus one pending re-fetch, the notLinked / loading / failed / loaded snapshot; Settings opts out of the outbox-change refetch), a change through the bridge (not linked, refusal and unreachable lines, then a refetch) and the page input's shape checks live once in `src/bridge-list-feed.ts`; each panel gives it its own bridge call, fixed failure message and intents. F018: `src/trusted-people-panel.ts` (Trusted People, with `renderer/panels/trusted-people.js` and `.css`, order 40) is a fourth feed: `trusted.list` on becoming linked, on open, on Try Again and after every change, opting out of the outbox-change refetch like Settings; it sends add, update and remove (`trusted.*`, Mac-app only on the bridge) through the feed's change, with fixed refusal lines by HTTP status (400, 404, 409, 412). F019: Pending Sends' feed call adds `paused` (the core's `sendPause`, true only when known paused) to each loaded list, and every change of the pause asks the feed to refresh; the renderer shows the paused notice between the shared list view's heading and its grouped box.
    - `src/popover-preload.cts`: the sandboxed preload, with a `PANELS` table of each panel's channels.
    - `renderer/popover.html`, `popover.css`, `popover.js`: the shell (toolbar of panel tabs, the selected panel, a shared `role="status"` footer); `renderer/panels/<id>.js` and `.css`: each panel's own page code. F021: the parts every list panel shares live in the shell, `window.Popover.ui` (element builders, recipient label, a row's recipient and message lines, time formatting, the open statuses' words and marks, a status chip, and a list view: heading and count, grouped box, its states with Try Again, rows with focus kept by `data-focus-key`) and `popover.css`'s `panel-` rules; a panel's own files add only what is its own. F025 adds to them what the Settings and Pending Sends panels share: the state view the list view is built on (heading, grouped box, loading / not-linked / failed states), the sheet (a modal form: title, fields, notice and alert lines, Close and Save Changes) and its dialog lines, with their `panel-` rules (dialog, sheet width, title, label, input, notice, alert line, footer, default button). F018 adds to them what Trusted People shares with Pending Sends: a list view over any snapshot's items (its `items` option; sends when not given), the sheet's title answered so a panel can retitle it, `returnFocus` (to the opener by `data-focus-key`, or the panel heading when it is gone), and the `panel-alert` width and `panel-destructive` button; and, shared by Trusted People and Pending Sends on their second use, `field` (a labelled input), `alert` (a modal alertdialog: title, detail, dialog lines, Keep as the focused safe default that Escape also chooses, and a destructive action) and `showBlocked` (a dialog's notice, its action disabled while blocked or busy).
    - **Registration seam for a later panel**: (1) `src/<panel>-panel.ts` exporting its `PopoverPanel` and channel constants; (2) one entry in `main.ts`'s popover `panels` array; (3) one entry in `popover-preload.cts`'s `PANELS` table; (4) `renderer/panels/<id>.js` (+ `.css`) and one `<script src="panels/<id>.js" defer>` line in `renderer/popover.html`; (5) its own tests. No other shared file changes.
  - **Pause All Sends (built, F019)**: a native checkbox item "Pause All Sends" in the Linked menu, right after "Open Bridge Panel…", checked while sending is paused; choosing it asks the core for the opposite of the state shown (unknown counts as not paused), with no confirmation alert, and the menu is rebuilt either way so it always shows the real state. Outside Linked it is not offered. The Pending Sends panel's `loaded` snapshot carries `paused`, refreshed on every change of the paused state, and its page shows a read-only notice above the list while paused (§5).
  - **Menu-bar status and alerts (built, F023)**: the Linked menu's status section, after "Pause All Sends" (whose position, and "Open Bridge Panel…"'s, are unchanged): a separator, the disabled "Last synced <time>" (or "Not synced yet") and "<n> pending · <m> scheduled" lines, then one line per active attention source in order (sync error, disabled; failed send, "A send failed — Show in History…", enabled). Its items and copy live in `src/status-menu.ts`, reusing `menu.ts`'s `menuDates`; `menu.ts` places it, shows the attention icon while any source is active (or a reset is recommended) and builds the tooltip parts. `menuSectionsFor(core, clock)` in `menu.ts` is the one builder of the menu's sections, used by `main.ts`'s `showMenu` and the tests' `menu-support.ts`. `MenuIntents.openPopover(panelId?)`: the failed-send line opens the popover on `send-history` (`SEND_HISTORY_PANEL_ID`). `PopoverWindow.open(panelId?)` sends the page one select message on `popover:select` (`POPOVER_SELECT_CHANNEL`) once it is ready, never replayed on a reload; the preload's `window.popover.onSelect(callback)` hands it to the shell, whose `shell.select(id)` selects and focuses that tab (an unknown id is ignored). Send History gains a payload-free `seen` intent (`send-history:seen`, any input ignored), sent while the History tab shows in a visible window, which clears the failed-send badge; its feed hands each loaded page to the core's failed sends.
  - **Permissions check (built, F024)**: a lost permission is the status section's first attention line, "A permission was lost — Check Permissions…" (enabled), which opens the popover on `permissions` (`PERMISSIONS_PANEL_ID`). The Permissions panel (`src/permissions-panel.ts`, `renderer/panels/permissions.js` and `.css`, order 110, after Settings) is a panel through the registration seam below, not a feed: it makes no bridge call and works in every app state. Its snapshot (`permissions:snapshot`) is `{ state: 'loaded', checkedAt (ISO or null), checking, permissions: [{ id: 'fullDiskAccess' | 'automation' | 'accessibility', status: 'granted' | 'missing' | 'unknown' }] }` in that order, published at start and on every change of the core's `permissions` (§3). The popover opening runs an explicit check; its intents are `check` (`permissions:check`, Check Again) and `openSettings` (`permissions:open-settings`, `{ id }`): only the three ids, each opening its fixed `x-apple.systempreferences:` pane through the opener `main.ts` gives it (`shell.openExternal`); an unknown id or malformed input throws, so the controller answers `INTENT_REFUSED`, and nothing opens.
  - **Health check (built, F027)**: every state's menu has "Run Health Check…" (Linked: right after "Open Bridge Panel…"; any other state: right after the state's action item, or its detail line when it has none), which opens the popover on `healthCheck` (`HEALTH_CHECK_PANEL_ID`). The popover is therefore reachable while signed out or unlinked; the other panels show their not-linked state there. The Health Check panel (`src/health-check-panel.ts`, `renderer/panels/health-check.js` and `.css`, order 120, after Permissions) is a seventh panel through the registration seam below, not a feed, and works in every app state. Its snapshot (`health-check:snapshot`) is `{ state: 'loaded', running, handle (the last handle the owner ran with, memory only, or null), text (the exact test text), status (the run's latest outbox status, or null), outcome ('passed' | 'failed' | 'refused' | 'timedOut' or null), message (one line for the outcome, or null) }`, published at start and on every change. Its one intent, `run` (`health-check:run`, `{ handle? }`), answers `{ ok: true }` once the run has started; a non-record, a non-string handle, a handle over `MAX_HANDLE_LENGTH` or one with control characters throws, so the controller answers `INTENT_REFUSED` and nothing runs. A blank or missing handle ends the run at once, refused, with nothing sent. Opening the popover never runs a check.
  - Both windows share one hardening helper in `main.ts`: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `will-navigate` prevented, `window.open` denied, and a page CSP of `default-src 'none'; script-src 'self'; style-src 'self'`.
- **`/authorize` page (function-served)**:
  - Server-rendered HTML from `oauth.ts` (D04), with one inline module script.
  - It loads the Firebase Auth JS SDK from the gstatic CDN, at the version pinned in `web-config.ts`, runs the Google popup, and posts the ID token to `/authorize-complete`. **Proven** (F001).
  - It has no framework and no build step, which keeps the consent surface small and auditable.

### Project Folder Structure

As built. Paths follow D02's monorepo.

```text
packages/
  daemon/                    Electron menu-bar app
    src/*.ts                 main process = the daemon, one flat folder: main.ts wires the modules (e.g. bridge-auth.ts
                             OAuth client, trpc.ts tRPC client, link.ts live link, chat-db.ts and sync.ts, sender.ts,
                             menu.ts, popover-window.ts and one <panel>-panel.ts per popover panel)
    src/*-preload.cts        contextBridge APIs (CommonJS, because sandboxed preloads can't be ESM):
                             popover-preload.cts, captioning-preload.cts
    renderer/                popover.{html,css,js} (the tray popover shell) and captioning.{html,css,js} (the
                             Captioning window): display state, emit intents, no Node or Firebase access
      panels/                each popover panel's script and stylesheet (e.g. settings.js, settings.css)
    assets/                  the tray icon templates (envelope*Template.png)
    scripts/                 build-app.mjs (build, sign, install the LaunchAgent) and send-for-real.mjs (the owner-run
                             real-send check, the daemon's `send:real` script)
    test/
  function/
    src/oauth.ts, src/oauth/ OAuth endpoints, the /authorize consent page and the client registry (D04 owns the endpoints)
```

## 2. Component Boundaries & Core Rules

### Main process (`daemon/src/*.ts`)

- **Responsibility**: Every external call (function, Firestore, Keychain, Apple) and all daemon state. It publishes snapshots to the renderer over named IPC channels, and replays the latest snapshot per channel when the window reloads. **Proven** in the echo app.
- **Boundary**: Never trusts renderer input as authority. An intent like "pause sends" becomes a tRPC call, and the function enforces it.

### Preloads (`daemon/src/*-preload.cts`)

- **Responsibility**: A small, typed bridge: `on<Channel>(callback)` for state and one function per user intent. The popover's preload (F017) exposes `window.popover.<panel>.onSnapshot(callback)` and one function per intent per panel (Pending Sends: `edit`, `cancel`, `refresh`; F021 Send History: `refresh`; F025 Settings: `save`, `refresh`; F018 Trusted People: `add`, `update`, `remove`, `refresh`; Connected Apps: `revoke`, `refresh`), plus the shell's `window.popover.hide()`. A sandboxed preload can require no app module, so it names each panel's channels again; `test/popover-window.test.ts` checks they match the panel module's (F018: `test/trusted-people-panel.test.ts` checks Trusted People's entry; `test/connected-apps-panel.test.ts`, Connected Apps').
- **Boundary**: Exposes no `ipcRenderer`, Node API or secrets to the page.

### Renderer (`daemon/renderer`)

- **Responsibility**: Display state (status, pending and scheduled sends, sign-in, pause, trusted list, doctor) and badges (D02).
- **Boundary**: No network calls, no Firebase SDK, no tokens. The CSP allows nothing remote (`default-src 'none'`, as in the echo app).

### Core Rules

- **Imports and dependencies**:
  - The renderer loads only scripts from its own folder.
  - The main process imports its own modules, and the bridge's leaf modules and router types from `packages/function/src`.
  - The function never imports from `daemon`.
  - Message bodies and handles are never logged (D03).
- **Reuse and ownership**:
  - Request and response shapes come from the router's types in `packages/function/src` and tRPC inference. They are never redeclared in the app.
  - Phone normalization lives in one function (D03 rule 5: `api-contract.ts`'s `normalizeRecipient` and `PHONE_REGIONS`, F025).

## 3. State Ownership

### Auth session

- **Owner & mechanism**:
  - The main process runs the OAuth native-app flow. It registers through DCR, then uses PKCE and an RFC 8252 loopback redirect on a port the OS assigns.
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

- **Owner & mechanism**: `src/status-view.ts` derives the status and holds no state: `statusView(core)` (undefined unless linked) reads the link's open requests for the counts (every open request, unpaged and live; not the Pending Sends panel's `outbox.listPending`, which is paged and refetched), `sendPause` for paused, the sync's health and the failed sends; `attentionOf(core)` gives the active sources in order; `onStatusViewChange(core, listener)` subscribes to every input (status, outbox changes, pause, sync health, failed sends). The only new state owners are `src/sync-health.ts` (`SyncHealth`, run by `MessageSync`: the last confirmed pass's end and the persistent-failure timer; `LinkedSync.health` and `onHealth`, cleared when the sync stops; `BridgeApp.syncHealth` and `onSyncHealth`) and `src/failed-sends.ts` (`FailedSends`, `BridgeApp.failedSends`: the newest history page observed, in which failed and unconfirmed requests count, and the time up to which the owner has seen them). The menu, its icon and its tooltip all read the same derivation.
- **Attention-source seam (used by F024)**: a new source adds (1) its variant to `AttentionSource` in `status-view.ts`, in order; (2) its line in `attentionOf`; (3) its subscription in `onStatusViewChange`; (4) its menu line and tooltip phrase in `status-menu.ts`'s `SOURCE_COPY`. F024's `permissionLost` joined first through all four.
- **Lifetime**: memory only. The health and the failed-send page reset with each sync and each fetch; what the owner has seen lasts until the app quits, so after a restart the newest page's failures show again until History is opened.

### Permissions (F024)

- **Owner & mechanism**: `src/permissions.ts` (`PermissionCheck`) is the Mac app's single owner of what macOS allows it; `BridgeApp` exposes it as `permissions`, built from `AppOptions.permissions` (the probes and the poll; inert when omitted, so tests that don't pass it see every permission unknown and none lost). It holds each permission's status (`granted`, `missing`, `unknown`), when the last check finished, whether one runs and `lost` (a permission seen granted in this run is now missing), with `onChange` listeners like `FailedSends`. `check(explicit)` runs the probes (D02 §2); the background poll runs from `BridgeApp.start()` until `stop()`, in every app state. `lost` feeds the attention seam above; the Permissions panel reads the rest.
- **Lifetime**: memory only, per run; nothing is written to disk.

### Health check (F027)

- **Owner & mechanism**: `src/health-check.ts` (`HealthCheck`) holds the latest run: whether it runs, its latest outbox status, its outcome and one line, and the last handle the owner ran with, with `onChange` listeners. `main.ts` builds it from the core (`status`, `sendPause`, `callBridge`); it adds no state to `BridgeApp` and no attention source (status-view.ts is unchanged). `run(handle?)` never rejects and runs one check at a time (D02 §2).
- **Lifetime**: memory only, per app run; nothing is written to disk, and neither the handle nor the text is logged.

### UI state

- **Owner & mechanism**: The latest snapshot per IPC channel, held in the main process and pushed to the renderer. Renderer-only state (open panels, form drafts) stays in the renderer.
- **Lifetime**: Not persisted. Settings and the trusted list live in Firestore and are written through tRPC.

## 4. Data & Backend Integration

- **Data flow**:
  - Every read that isn't an event, and every write, goes through tRPC with the bearer access token (D04), F004's connected-apps list and revoke included (`apps.list`, `apps.revoke`); `/firebase-token` is the only REST call.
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
  - **Send History, "Ledger Rows with Inline Trace" (F021, decided 2026-12-05)**: the same grouped rows as Pending Sends (shared `panel-` rules) under a "History" tab (order 20, a clock-with-return-arrow glyph): recipient, a one-line text, then a muted line of status chip · when (created: "3:42 PM" today, "Tue 3:42 PM" this week, else "Dec 1, 3:42 PM", in a `<time>` with the full date as its title; scheduled: "for" its local time in its own zone) · "by" the requesting app (its name, "Unknown app · a1b2c3", or "(revoked)"; full id in the title). Finished statuses add their own marks (sent a ring, delivered a dot, failed and unconfirmed a cross, cancelled a dash); a failed row adds an error reason line, an unconfirmed one the same line reading "May have been sent; check Messages", and a retrying one a warning line, each with an inset 3px left scan cue. A "Details" button (`aria-expanded`, labelled "Details, {recipient}, {status}") discloses the trace in place: Created, Sent and Delivered when reached, Scheduled, App (name, Revoked, full id selectable to match the Connected Apps panel), and the attempts ("#2 · 3:41:07 PM · SMS · participant · Error: send_error"; never a body). The heading is "Send History" with its count and failure summary ("50+ · 2 failed, 1 unconfirmed, 1 retrying"). No filter, no day grouping, no dialogs; empty "No sends yet", failed "Couldn't load send history" with Try Again, and "Showing the 50 most recent sends." when more exist. History-only classes use `sh-`.
  - **Connected Apps**: a "Connected Apps" tab (order 50, after Trusted People, a four-squares glyph) built only from the shared `panel-` rules (no stylesheet of its own). A muted explainer, "Every app signed in to your bridge. Revoke signs it out everywhere at once.", then one row per app: other apps by last use (newest first, ties by name A–Z), this Mac last with a muted "This Mac" line; the name (control characters dropped, "Unnamed app" when empty), then "Connected <short date> · Last used <short date>". Each row's "Revoke…" opens the shared alert, Cancel the safe default, with the old menu alert's copy ("Revoke this Mac?" / "Revoke “<name>”?"); a refusal shows inside the open alert, and a revoke done is announced on the footer.
  - **Permissions (F024)**: the last tab, "Permissions", with a 20px shield glyph in the tabs' stroke style; order 110, after Settings (its Cmd shortcut follows the tab order). Heading "Permissions". One grouped row per permission: its name ("Full Disk Access", "Automation for Messages", "Accessibility"), a shape-and-word chip (Allowed: a filled dot, `perm-mark-allowed`; Not allowed: the shared cross; Not checked yet: the shared hollow ring), and, when not allowed, a one-line reason ("Needed to read your messages and contact names."; "Needed to send texts through Messages."; "Needed only to start a new conversation when a text to someone new fails."), and for unknown Automation "Open Messages, then choose Check Again. If macOS asks to let iMessage Fire Bridge control Messages, choose Allow." Missing and unknown rows have "Open System Settings" (its accessible name includes the permission). Under the group, "Checked 3:42 PM" (a `<time>`) or "Not checked yet", and "Check Again", `aria-disabled` while a check runs so it keeps focus. Focus on a row's button is kept across re-renders by `data-focus-key`. It announces nothing itself. Permissions-only classes use `perm-`. No new tokens.
  - **Health Check (F027, shrunk 2026-12-06)**: the last tab, "Health", with a 20px heart-and-pulse glyph in the tabs' stroke style; order 120, after Permissions. Heading "Health Check". One form, no sheet and no step list: the field "Send one test text to" (starting with the handle last run with), a refusal line (`role="alert"`), "The text sent:" with the exact text in an inset, "Run" (`aria-disabled` while a run runs, so it keeps focus), a muted live status line ("Running…", then "Status: <outbox status>") and the outcome line in bold (an error colour when failed). The footer gets exactly two announcements per run (started; ended with its message), never on the first snapshot after a page load. Permissions' allowed dot and History's delivered dot share `popover.css`'s `panel-mark-passed`, and History's cancelled dash `panel-mark-skipped`. Health-only classes use `hc-`. No new tokens.
- **Accessibility**: Not confirmed as a target. As a baseline:
  - Semantic controls.
  - A `role="status"` region for sign-in and status messages (as the `/authorize` page does).
  - Full keyboard use of the tray window.
  - Visible focus.
  - Tray popover (F017): the tablist is one tab stop (arrows, Home and End; Cmd+1 to Cmd+7 select a tab); every field has a label; Enter submits the sheet and Cmd+Enter saves from the message field; Escape closes the open dialog (keeping its draft) or else hides the window; focus returns to the button that opened a dialog, or to the panel heading when its row is gone.
  - **Settings panel (F025, decided 2026-12-05: "grouped values, edit a group in a sheet, toggle single values in place")**: three groups, each a title row, a group box and a one-line footnote saying when a change applies. General: "Default phone region" (a `<select>` of the snapshot's regions, named by `Intl.DisplayNames` plus the calling code, sorted by name; applies to new sends) and "Keep the Mac awake while sends are pending" (a `role="switch"` checkbox whose whole row is its label), both saved in place on change. Sending Attempts (retry limit, switch to SMS after; applies to sends created after the save) and Retry Waits (first and longest wait, with plain words such as "(1 hour)" from 60 s; applies from each pending send's next retry) show read-only values and an Edit… button that opens a sheet holding the group's two fields, saved together so the bridge checks the pair. A blank or non-whole number is refused locally; every refused field gets its reason line (`aria-describedby`), `aria-invalid` and focus (the first, in order); a refusal with no field in the sheet goes to its `role="alert"` line; editing either field of the pair clears both reasons. An in-place refusal reverts the control, shows its reason under the row and announces it on the footer. Each sheet keeps its unsaved draft however it closes until saved; a live snapshot never overwrites or closes an open sheet, and outside Linked its Save is disabled with a notice. No new tokens.

## 6. Frontend Verification

- **Main-process logic**:
  - **Tool / method**: Vitest with fakes for Keychain, tRPC and Firestore (D02).
  - **Scope**: Token refresh and the `invalid_grant` path, the `/firebase-token` exchange, listener resubscribe, and IPC snapshot replay (F017: `packages/daemon/test/popover-window.test.ts` covers the popover's replay on every page load and its intent routing; `packages/daemon/test/pending-sends-panel.test.ts` covers the Pending Sends panel end to end on the emulator bridge; F021: `packages/daemon/test/send-history-panel.test.ts` covers the Send History panel the same way, and its preload channels; F025's `settings-panel.test.ts` the Settings panel and `keep-awake.test.ts` keep-awake on a stand-in blocker; F018: `packages/daemon/test/trusted-people-panel.test.ts` covers the Trusted People panel the same way; F023: `packages/daemon/test/status.test.ts` covers the menu's status section, both attention sources raising and clearing, and the badge clearing when History opens and showing again after a restart, on the emulator bridge, `menu.test.ts` the status section's dates, icon and tooltip, and `popover-window.test.ts` the one-shot select; F024: `packages/daemon/test/permissions.test.ts` covers the permissions check on a fake macOS, the Automation probe's outcomes and background guard, the Permissions panel's snapshot and intents, and the permission-lost badge in the menu on the emulator bridge; F027: `packages/daemon/test/health-check.test.ts` covers the health check end to end on the emulator bridge with a fake `osascript` and a fixture chat.db (delivered, failed and timed-out runs, the refusals, one run at a time, the cancel of an unsent request, and the panel's snapshot and intent), `menu.test.ts` the "Run Health Check…" item in every state, and `popover-window.test.ts` its preload channels). The renderer's announcements, History's seen detection and the Permissions and Health Check pages have no DOM harness: their snapshot contracts are tested, and D02's real-Mac pass covers the rest.
- **OAuth flow end to end**:
  - **Tool / method**: The emulator suite through the Hosting emulator (`packages/function/test/oauth.test.ts`), plus a manual production run of the daemon CLI or app with Claude.ai (D04).
  - **Scope**: Discovery, registration, PKCE, refresh, and the consent page with real Google sign-in.
- **Electron security settings**:
  - **Tool / method**: Review checklist (no automated check yet).
  - **Scope**: Context isolation, no Node integration, renderer CSP, and preload exposing only typed functions.

## 7. Open Questions

- [x] **Renderer framework** (F017, 2026-12-05): plain HTML and plain JS with no build step, as F008's Captioning window. Each popover panel is one classic deferred script (an IIFE) that registers on the one shared registry the shell defines (`window.Popover.addPanel`), with panel-prefixed CSS classes and no other globals. No new dependency and no second browser tsconfig; main re-checks every intent, so typed renderer code would buy little.
- [x] **Keychain library** (F003, 2026-11-30): The built-in `/usr/bin/security` tool through stdin, with a hex-encoded value. No new dependency, and it adapts the spike code. Accepted risk: the item's ACL trusts `/usr/bin/security`, so any same-user process can read it through that tool without a prompt. Narrowing it with `-T <app path>` would bring back a prompt after every rebuild.
- [ ] **Daemon registration**: DCR, the default, or a CIMD document hosted on the owner's Hosting site. DCR is proven for the daemon. The function's CIMD path is proven with Claude.ai, but the daemon registers by DCR only; it has no CIMD option. CIMD avoids a DCR record per install, but ties the client to the deployed site.
- [ ] **Custom claim across refresh**: Confirm with a run longer than an hour that the `owner` claim survives the Firebase ID-token refresh (F000 check).
