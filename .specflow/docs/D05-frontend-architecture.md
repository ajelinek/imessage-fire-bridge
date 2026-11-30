# D05 — Frontend Architecture

**Last updated**: 2026-11-30
**Inputs**: [D01](D01-project-overview.md), [D02](D02-system-architecture.md), [D04](D04-backend-architecture.md), spikes F000 (Electron echo app, `spike/src/electron`) and F001 (OAuth, `spike/src/scripts/oauth-daemon.ts`)
**Scope**: The two user-facing surfaces: the Electron menu-bar app and the `/authorize` sign-in page the function serves. AI clients (Claude and others) are external; their contract is D04. Visual direction (D06) and the page inventory (D07) don't exist yet. Spike code shows the patterns; everything not marked **Proven** is proposed.

## 1. Frontend Structure & Rendering

**Governing conventions**: D02 (Electron, built from source; TypeScript; the `pnpm` monorepo with `packages/daemon`, `packages/function` and `packages/shared`) and D04 (backend contracts and security). There's no `AGENTS.md` yet, and no conflicts were found.

- **Menu-bar app (Electron)**:
  - The main process is the daemon (D02). It does all network, Firebase, Keychain, `chat.db` and AppleScript work.
  - The renderer only displays state and sends user intents. It gets them through a `contextBridge` API in the preload script, with `contextIsolation: true` and `nodeIntegration: false`. **Proven** in the F000 echo app.
  - The window is a tray popover, not a routed app. There is no client-side router.
- **`/authorize` page (function-served)**:
  - Server-rendered HTML from `oauth.ts` (D04), with one inline module script.
  - It loads the Firebase Auth JS SDK from the gstatic CDN, at the version pinned in `web-config.ts`, runs the Google popup, and posts the ID token to `/authorize-complete`. **Proven** (F001).
  - It has no framework and no build step, which keeps the consent surface small and auditable.

### Project Folder Structure

Proposed. Paths follow D02's monorepo; the spike paths they come from are noted.

```text
packages/
  daemon/                    Electron menu-bar app (spike: src/electron, src/scripts)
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
  shared/                    types, zod schemas and apiVersion, shared by daemon and function
```

## 2. Component Boundaries & Core Rules

### Main process (`daemon/src/main`)

- **Responsibility**: Every external call (function, Firestore, Keychain, Apple) and all daemon state. It publishes snapshots to the renderer over named IPC channels, and replays the latest snapshot per channel when the window reloads. **Proven** in the echo app.
- **Boundary**: Never trusts renderer input as authority. An intent like "pause sends" becomes a tRPC call, and the function enforces it.

### Preload (`daemon/src/preload`)

- **Responsibility**: A small, typed bridge: `on<Channel>(callback)` for state and one function per user intent.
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
  - Phone normalization lives in `shared` (D03 rule 5).

## 3. State Ownership

### Auth session

- **Owner & mechanism**:
  - The main process runs the OAuth native-app flow. It registers through DCR, or through CIMD with a hosted metadata document, then uses PKCE and an RFC 8252 loopback redirect on a port the OS assigns.
  - It stores the client registration and tokens in the macOS Keychain through Electron `safeStorage` or `keytar` (D02).
  - The spike CLI uses the `security` command, which briefly puts the item on the process list. Fine for a spike, not for the app.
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

### UI state

- **Owner & mechanism**: The latest snapshot per IPC channel, held in the main process and pushed to the renderer. Renderer-only state (open panels, form drafts) stays in the renderer.
- **Lifetime**: Not persisted. Settings and the trusted list live in Firestore and are written through tRPC.

## 4. Data & Backend Integration

- **Data flow**:
  - Every read that isn't an event, and every write, goes through tRPC with the bearer access token (D04).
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
  - Both surfaces are small and plain. The spike uses inline styles, which is fine for the `/authorize` page because it stays a single self-contained page.
  - Renderer styling waits for D06.
- **Accessibility**: Not confirmed as a target. As a baseline:
  - Semantic controls.
  - A `role="status"` region for sign-in and status messages (as the `/authorize` page does).
  - Full keyboard use of the tray window.
  - Visible focus.

## 6. Frontend Verification

- **Main-process logic**:
  - **Tool / method**: Vitest with fakes for Keychain, tRPC and Firestore (D02).
  - **Scope**: Token refresh and the `invalid_grant` path, the `/firebase-token` exchange, listener resubscribe, and IPC snapshot replay.
- **OAuth flow end to end**:
  - **Tool / method**: The emulator suite through the Hosting emulator (`spike/test/oauth.test.ts`), plus a manual production run of the daemon CLI or app with Claude.ai (D04).
  - **Scope**: Discovery, registration, PKCE, refresh, and the consent page with real Google sign-in.
- **Electron security settings**:
  - **Tool / method**: Review checklist (no automated check yet).
  - **Scope**: Context isolation, no Node integration, renderer CSP, and preload exposing only typed functions.

## 7. Open Questions

- [ ] **Renderer framework**: Plain HTML and TypeScript, as in the echo app, or a small framework once the tray UI grows (send lists, trusted-list editor). Decide in D06 and D07, when the screens are known.
- [ ] **Keychain library**: Electron `safeStorage` (built in, encrypts with a Keychain-held key) or `keytar` (stores directly in the Keychain, native module). `safeStorage` avoids a native dependency.
- [ ] **Daemon registration**: DCR, the default, or a CIMD document hosted on the owner's Hosting site. DCR is proven for the daemon. The function's CIMD path is proven with Claude.ai, but the daemon's `--cimd` run hasn't happened yet. CIMD avoids a DCR record per install, but ties the client to the deployed site.
- [ ] **Custom claim across refresh**: Confirm with a run longer than an hour that the `owner` claim survives the Firebase ID-token refresh (F000 check).
