---
feature: mac-app-sign-in-and-live-link
fid: F003
status: done
---

# Mac App Sign-In and Live Link (F003) — High-Level Design

## 1. Feature Overview

The owner builds the Mac menu-bar app from source and signs in once with their own Google account. From then on, the app starts at login, comes back on its own after a crash, and holds a live, read-only link to the bridge, so send requests reach the Mac the moment they're made. It's the base the sync and send features (F005, F012) build on.

### In Scope

- **One-step build and start at login**: One command builds the menu-bar app from source, signs it ad hoc on the owner's Mac, and installs the one per-user LaunchAgent that starts it at login and restarts it after a crash (a menu Quit exits cleanly and stays quit until the next login). It's a menu-bar app only, with no Dock icon. It lives in the new `packages/daemon` workspace package, moved and adapted from the spike's Electron echo app and OAuth daemon.
- **Sign in once**: On first launch, the app shows "Signed out" and opens nothing. When the owner chooses "Sign In…" (owner decision, 2026-12-09), the app registers itself with the bridge as an OAuth client and opens the browser once for the owner's Google sign-in on the F002 consent page. Later launches, and restarts after a crash, reuse the stored credential with no browser.
- **Keychain-only credential**: The app's bridge registration and tokens are stored only in the macOS Keychain, never in a plain file, never in logs, and never on a process's command line.
- **Live, read-only link**: The app trades its bridge access token for a Firebase sign-in that carries the owner claim, and receives new and changed open send requests in real time. The bridge brings back `/firebase-token`, and the deploy grants the bridge the role it needs to mint that sign-in. The Firestore rules let only an owner-claim session read the outbox, and deny every client write. The link survives Firebase's hourly sign-in refresh.
- **Status in the menu**: A native menu-bar menu (Electron `Tray` + `Menu`, no window) shows whether the app is signed out, signing in, linked, or needs attention, with a short reason. A revoked or expired sign-in returns the app to "Sign in". Copy and icons are in Key Constraints.
- **Version handshake**: The app and the bridge share one API version number. An incompatible pair refuses to link, and the app tells the owner which side to update: update the app, or redeploy the bridge.

### Out of Scope

- **Acting on send requests**: Claiming, sending, confirming and scheduling are out (F012 and later). F003 only receives send requests and keeps them current in the app.
- **Message sync and `chat.db` access**: Reading Messages history, Full Disk Access, Automation and Accessibility are out (F005, F024). F003 needs no macOS privacy permissions.
- **Connected-apps list and per-app revocation**: Out (F004). F003 only reacts correctly when its sign-in stops working, whatever the cause.
- **The tRPC API**: Out. F003's only bridge call beyond OAuth is `/firebase-token`, so the router and its first procedures arrive with F005 and F012 (decided). `/firebase-token` carries and checks the API version through a small version-check helper that tRPC middleware reuses later.
- **The full status surface**: Sync times, send counts, badges, the pause switch, settings and doctor are out (F019, F023, F024, F025). F003's menu covers only sign-in and link state.
- **Signed or notarized releases, and more than one Mac**: There are no downloadable builds, and a second Mac running the app is unsupported (D02).
- **The setup guide**: The written guide is out (F026). F003 ships the build command and the deploy change, not the prose.

---

## 2. Acceptance Criteria

- **Browser only on first sign-in**: Only "Sign In…" opens the browser; a first launch with nothing stored in the Keychain shows "Signed out" and waits for it (owner decision, 2026-12-09). A restart, a crash restart, a reboot, or a launch while the Mac is offline opens no browser. When the network returns, the app links on its own, without the owner doing anything.
- **Send requests arrive live, in order, and keep arriving**: An open send request created while the app is linked reaches the app within 2 seconds. Its later status changes arrive in the order they happened. A request created while the app was offline or not running arrives once the app reconnects, with no polling and no duplicate. After the Firebase sign-in refreshes, the owner claim is still present and changes keep arriving. On the emulator suite, this is shown with a forced refresh. In production, it's shown on a run longer than an hour. The app also refreshes its bridge session on its own within each access-token lifetime, so a run of weeks never outlives the 30-day refresh token.
- **Losing the sign-in is clean, and losing the network is not losing the sign-in**: When the bridge refuses a refresh because the owner account was disabled or deleted, or the client was revoked, the app closes the listener, signs out of Firebase, deletes its tokens from the Keychain, and shows "Sign in". It does this within one access-token lifetime. A refresh that fails because the bridge is unreachable keeps the stored credential and the live listener, shows "needs attention: bridge unreachable", and retries. Note: While the login keychain is locked, the bridge-session refresh is held; revocation is detected within one access-token lifetime after the next successful Keychain read, as already accepted for bridge unreachable.
- **Only the owner's live session can read, and only the outbox**: A session without the owner claim, an unauthenticated client, or a bad or forged bearer token at `/firebase-token` gets no outbox read and no custom token. An owner-claim session is denied every write, and every read outside the outbox. `/firebase-token` mints a token only for the caller's own UID.
- **An incompatible pair never half-links**: An app and a bridge with different API versions open no listener. The menu names the side to update: "update the app" when the app is older, "redeploy the bridge" when the bridge is older. A compatible pair links normally.

### Key Constraints

- **Reuse the spike, don't rewrite it**: The app's main process and its snapshot store (latest-value map with `updateStatus`/`send`) come from `spike/src/electron`; the preload, renderer and IPC snapshot replay are ported with the first feature that ships a window. The OAuth client, loopback redirect, token store and `/firebase-token` exchange come from `spike/src/scripts/oauth-daemon.ts`, `listen.ts` and `lib.ts`. The `/firebase-token` handler comes from `spike/src/functions/router.ts`. The emulator tests port `realtime`, `owner-lock` and `rules` from `spike/test` at `b4bf1fa`. `spike/` itself stays frozen.
- **Dependencies already pinned in the repo**: The daemon uses `electron` 45.5.0 (proven in the spike), `firebase` 13.4.0 and `@modelcontextprotocol/client` 2.4.0, which supplies the OAuth client: discovery, DCR, PKCE and refresh. Any new package, such as an app packager or a Keychain library, needs a decider-approved, named justification. Approved: `@electron/packager`, exact-pinned, a devDependency of `packages/daemon` only. It builds the `.app` with correct inside-out signing of the nested Electron code (Framework and helpers), helper-app renaming and `LSUIElement` (no Dock icon), signing ad hoc by default and with a named identity only when the owner sets a signing-identity environment variable. Nothing is added at runtime. The Keychain uses macOS's built-in `/usr/bin/security` tool in interactive mode, with the command and the hex-encoded value (`-X`) passed on stdin. That adapts the spike's Keychain code, adds no dependency, and keeps secrets off the process list. Accepted risk: the item's ACL trusts `/usr/bin/security`, so any process running as the same user can read it through that tool without a prompt. That is accepted for a single-owner Mac with a revocable, owner-locked, bridge-scoped credential.
- **API contract in a leaf module, no `packages/shared` yet**: The API version constant and the version-check helper live in a dependency-free module (no zod; the request and response shapes are checked in the handler) in `packages/function` (e.g. `src/api-contract.ts`). `packages/daemon` imports it from source by relative path and compiles it into its own build (`tsconfig.build.json` `rootDir`), so the function's deploy path is untouched. If the daemon build resists the cross-package import, fall back to a duplicated constant plus a contract test. `packages/shared` arrives with F005/F012, when real shared Firestore schemas exist.
- **Registration and audience**: The app registers through DCR as a public client (`token_endpoint_auth_method: none`), with PKCE and an RFC 8252 loopback redirect on an OS-assigned port. That's D05's default, and it's proven by F001. The app asks for the bridge's base-URL audience. `/firebase-token` accepts only tokens for that audience, so a connector token held by an AI client (audience `/mcp`) can't open a live Firestore link.
- **The owner lock stays intact**: `/firebase-token` mints `{ owner: true }` only for the UID in the verified access token, so it never creates a second user, and it never re-enables sign-up (D04 §4). The deploy grants the function's runtime service account the Service Account Token Creator role on itself, idempotently, with the F002 policies.
- **Menu-bar surface is a native menu, decided as "Status Line"**: A pure `menuFor(state)` returns the menu items, so every state is unit-tested with Vitest and no Electron. Each menu is a disabled status line, a disabled detail line, an optional action, then a separator and "Quit iMessage Fire Bridge" (⌘Q, exits 0 so `KeepAlive` leaves it quit). The tooltip reads "iMessage Fire Bridge: <status line>". `<n>` and `<m>` are the real handshake integers; `<host>` is the build-time bridge host (the emulator build shows its emulator host).

  | State | Status line | Detail line | Action |
  |---|---|---|---|
  | Signed out | Signed out | Sign in to link this Mac to the bridge. | Sign In… |
  | Signed out after revoke or expiry | Signed out | The bridge ended this sign-in. | Sign In… |
  | Signing in | Signing in… | Finish in your browser. | Open Sign-In Page Again… |
  | Linked | Linked | Bridge: <host> | none |
  | Bridge unreachable | Needs attention: bridge unreachable | Retrying on its own. | none |
  | Network down | Needs attention: network down | Retrying when the network is back. | none |
  | App older | Needs attention: update the app | App API v<n>, bridge API v<m>. | none |
  | Bridge older | Needs attention: redeploy the bridge | App API v<n>, bridge API v<m>. | none |
  | Keychain locked | Needs attention: keychain locked | Enter the keychain password when macOS asks. | Unlock Keychain… |

  "Open Sign-In Page Again…" makes one `shell.openExternal` call on the pending `/authorize` URL; a flow timeout returns the app to Signed out. "Unlock Keychain…" makes one Keychain read, so macOS shows its own unlock prompt; it opens no browser, and while the keychain stays locked only this action or the next app start reads it again. The icon is a macOS template image (`*Template.png`, @1x and @2x, 18pt canvas, black plus alpha, system-tinted) of a monochrome envelope: a hollow outline for Signed out and Signing in, solid for Linked, and solid with a dot badge at top right, set off from the envelope by a clear ring, for Needs attention (the D02 problem badge that F019 and F023-F025 reuse). No colour, no animation, no new dependency, `LSUIElement` (no Dock icon). The spike's `window-all-closed` quit handler is removed.
- **The renderer stays dumb (from the first window)**: F003 has no window, so this applies from the first feature that ships one: context isolation on, Node integration off, CSP `default-src 'none'`, and a preload that exposes only typed state subscriptions and intents. Tokens and Firebase stay in the main process (D05).
- **Nothing sensitive leaves the main process**: Logs and IPC status carry no tokens or secrets, and no outbox `text` or `to` values. The spike's listener logged `to`; the app must not.
- **The bridge address is fixed at build time**: The build takes the bridge URL from the repo's Firebase project, the same default the deploy uses. An emulator build points at the Hosting emulator. The owner never types an address into the app.
- **Automated tests run on the emulator suite only**: These are manual production checks, not automated gates:
  - Real Google sign-in from the app.
  - After a rebuild, the Keychain gives no prompt and the token refresh still works.
  - The Background Items approval for the LaunchAgent, and the restart after a crash (a menu Quit stays quit).
  - VoiceOver on the image-only status item: what it reads (it falls back to the tooltip).
  - The owner claim and the listener surviving a Firebase ID-token refresh on a run longer than an hour.
  - The deployed Token Creator grant.
  - The real `security` exit status and error text for each refusal the app treats as a locked keychain (a cancelled unlock prompt, a prompt macOS could not show, a failed authentication). Then lock the login keychain, start the app, cancel the prompt, choose "Unlock Keychain…" and enter the password: the menu shows "Linked" with no browser.

---

## 3. User Journey

- **Owner builds the app and deploys the bridge**
  - One command builds `packages/daemon` into a menu-bar-only `.app`, signs it ad hoc on the owner's Mac, and writes and bootstraps the per-user LaunchAgent (`RunAtLoad`, `KeepAlive` `SuccessfulExit: false`). A rebuild boots out the old job first.
  - The existing deploy command publishes the bridge with `/firebase-token` and the outbox read rule, and grants the Token Creator role alongside the F002 policies.

- **Owner launches the app for the first time**
  - A menu-bar icon appears. The menu reads "Signing in…" because the app finds nothing stored in the Keychain.
  - The app registers through DCR, stores the registration in the Keychain, starts a loopback listener on an OS-assigned port, and opens the browser on the bridge's `/authorize` page.

- **Owner signs in with Google in the browser**
  - The consent page and owner-only sign-in work exactly as in F002. The page shows the app's name, and the redirect goes back to the loopback address.
  - The app exchanges the code with PKCE for an access token and a refresh token, both for the base-URL audience, and stores them in the Keychain. Then it closes the loopback listener.

- **Owner sees the menu turn to "Linked"**
  - The app posts its access token and API version to `/firebase-token`. The bridge checks both, then returns a custom token carrying `{ owner: true }` for the caller's UID.
  - The app calls `signInWithCustomToken` and opens an `onSnapshot` listener on open outbox items (`scheduled`, `queued`, `retry_wait`, `claimed`, `sending`) in the `bridge` database. The rules allow the read only for the owner claim.
  - The menu shows "Linked". New and changed send requests flow into the app's in-memory state as they happen, ready for F012.

- **Owner leaves the app running, logs in or reboots, and it stays linked with no browser**
  - Firebase refreshes its own ID token hourly, and the owner claim carries across, so the listener stays live. The app also refreshes its bridge session within each access-token lifetime, which rotates the refresh token and confirms the sign-in is still valid.
  - On a login, a reboot or a crash restart, the app reads the Keychain, refreshes, trades at `/firebase-token`, and relinks with no browser.
