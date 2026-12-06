# D04 — Backend Architecture

**Last updated**: 2026-11-30
**Inputs**: [D01](D01-project-overview.md), [D02](D02-system-architecture.md), [D03](D03-common-data-model.dbml), spikes [F000](../features/F000-firebase-tech-spike/overview.md) and [F001](../features/F001-mcp-oauth-spike/overview.md) and [F002](../features/F002-owner-locked-mcp-connector/overview.md) (the connector as built)
**Scope**: The bridge function: its owners, entry points, auth, data access and operations. The daemon is a backend *client* here; its internals belong to its own design. **Proven** marks behaviour shown in production by F001; everything else is the confirmed design or a labelled proposal. Sections describe the function as built in F002 (`packages/function`); the tRPC router is built (F005 `sync.pushMessages`, F006 updates and reactions; F012 is still to come), the read tools `list_chats` and `read_thread` are built (F009, over the router's `read` procedures), and `/firebase-token` arrives with F003.

## 1. Backend Structure

**Approach**: One HTTPS Cloud Function (`api`, 2nd gen, Node 22, `us-central1`) holds every server-side concern (D02). Firebase Hosting fronts it: `https://<project>.web.app/**` rewrites to `api`, which gives the function a domain root. OAuth discovery (RFC 8414, RFC 9728) needs the `/.well-known/*` paths at the root, and the `cloudfunctions.net/api` URL can't provide that. **Proven** (F001).

The Express app is built on the first request and cached for the instance's lifetime, because function params and secrets only resolve at request time.

Code lives in `packages/function` (F002 absorbed the spike's function code; the spike itself is in git history). `packages/shared` was not created (D02): the daemon compiles the bridge's leaf modules (`api-contract.ts`, `web-config.ts`, `local-time.ts`) through `packages/daemon/tsconfig.build.json`, and imports the router's types from `packages/function/src`. The API version constant and version-check helper live in `src/api-contract.ts`.

### Entry and routing (`index.ts`)

- **Responsibility**: Builds the Express app. Mounts the auth router, the authorization server metadata, `/authorize-complete` and the MCP endpoint. Logs one line per request. `/firebase-token` is added by F003, and tRPC by F005/F012 (F004's connected-apps REST pair is now the `apps` procedures).
- **Boundary**: Holds no business logic. It wires owners together and resolves config (`PUBLIC_URL`, `ACCESS_TOKEN_TTL_SECONDS`, the `OAUTH_SIGNING_KEY` secret).

### OAuth facade (`oauth.ts`)

- **Responsibility**: Makes the function its own OAuth 2.1 authorization server. It owns the `OAuthServerProvider` (authorize, code exchange, refresh, token verification, in `oauth.ts`), the client store (DCR records in Firestore, CIMD documents fetched on demand, in `oauth/clients.ts`), and the `/authorize` sign-in page (`oauth/consent-page.ts`).
- **Boundary**: Built on the auth router and metadata handler of `@modelcontextprotocol/server-legacy/auth`, and the bearer middleware of `@modelcontextprotocol/express`. It issues and verifies tokens. It never touches message data.

### MCP adapter (`mcp.ts`)

- **Responsibility**: A stateless endpoint on the v2 SDK (`createMcpHandler`). Each request gets a fresh `McpServer` from a factory, with JSON responses. It serves `whoami`, and from F009 `list_chats` (most recent first, optionally only the chats a person is in) and `read_thread` (one chat's messages in order, paged). From F010 it also serves `search_messages` (words, optionally by chat, sender and date range, newest first, at most 50 per call) and `search_chats` (chats by name). From F011 it also serves `messages_since`: an opaque `v1.<syncEpoch>.<rowid>` cursor, pages read in rowid order, one-time codes left out while the cursor still moves past them, and a stale answer after a reset of the cloud copy (each `sync.wipe` call moves `syncEpoch` on). From F012 it also serves `send_text` (any handle or existing chatGuid; idempotent on `requestId`; returns at once with queued, or failed with a reason) and `send_status`. The router's `outbox.claim`, `outbox.markSending`, `outbox.recordAttempt` and every `sync.*` procedure are Mac-app only (a `macAppOnly` middleware; `contextOf` marks `/trpc` callers as the Mac app and MCP callers as not). API version 6. From F013: hard failures retry with backoff (`retry_wait`, claimable once `nextAttemptAt` passes by server time), the claim answers the attempt number and the service (iMessage, or SMS for a phone handle after the configured failed attempts), and API version 7. From F014 the claim also answers `lastMethod`, so the Mac can escalate a handle with no chat from participant to the ui method (API version 8). From F015 `outbox.recover` (Mac-app only) settles a claimed or sending request whose lease ended, from the Mac's `chat.db` finding (API version 9). From F016 `send_text` takes an optional `sendAt` (a local date-time, no offset) and `timezone` (IANA, only with `sendAt`; else the owner's `settings.ownerTimezone`, and `PRECONDITION_FAILED` without one): a future `sendAt` is stored `scheduled` and claimable once it passes by server time, a past one is queued, and answers and `send_status` show `sendAt`, `localSendAt` and `timezone`. The Mac-app-only `settings.setOwnerTimezone` keeps the owner's zone in step with the Mac's (API version 10). From F017 it also serves `list_pending_sends` (the open requests, oldest due first, with their text and `canEdit`/`canCancel`), `edit_send` (to, text and sendAt of a scheduled or queued request) and `cancel_send` (a scheduled, queued or retry_wait request; never once claimed), over `outbox.listPending`, `outbox.edit` and `outbox.cancel`, which any signed-in client may call (the Mac app's tray popover calls them too). A change the request's status does not allow is a normal result (`changed: false`, a reason code and a fixed message), not a tool error; `send_status` shows `cancelled` (API version 11). From F021 it also serves `list_send_history` (read-only: every send request, newest first by creation, any status, each with its text, attempts without bodies and `requestedBy` { id, name, revoked }, the id the Connected Apps list uses; paged by `limit` and `before`), over `outbox.history`, which any signed-in client may call (the Mac app's tray popover's Send History panel calls it too); a `before` that names no request is not found (API version 12). From F025 the router's `settings` namespace also has `settings.get` and `settings.update` (the owner's retry limit, SMS switch, retry waits, default phone region and keep-awake; `settings.ts`), Mac-app only like `setOwnerTimezone`, with **no MCP tool**, so an agent can neither read nor change them. The router checks only the change's JS types (a strict object, at least one field: a wrong type is `BAD_REQUEST`); ranges, whole numbers, region codes and the two cross-field rules are `settings.ts`'s, answered as `{ changed: false, problems }` and logged by field name only. The recipient rule reads a number typed without a country code in the owner's `defaultPhoneRegion` (D03 rule 5), and the backoff is read at each failure (API version 13). From F018 it also serves `list_trusted_people` (read-only, over `trusted.list`: each person's id, full name, phone in E.164, email and added time). It has no tool that writes the list. The descriptions of `read_thread`, `search_messages` and `messages_since` state the trusted-people rule (API version 14). From F019 it also serves `sending_paused` (read-only, no input: `{ sendsPaused, pausedAt }`, pausedAt ISO UTC or null) over `settings.sendsPaused`, which any signed-in client may call; `settings.setSendsPaused` (`{ paused }`, answering the same view) is Mac-app only and no MCP tool writes the pause. While paused, `outbox.claim` claims nothing and answers `{ claimed: false, paused: true }` (a request not due still answers `{ claimed: false }`, checked first); `outbox.create`, edit, cancel and recover are unchanged. `send_text`'s and `list_pending_sends`' descriptions say requests wait while paused and point to `sending_paused` (API version 15). Hardening: `list_pending_sends` and `edit_send` (`outbox.listPending`, `outbox.edit`) answer each request's requesting app (`requestedBy` { id, name, revoked }, as `list_send_history` does) in place of its raw client_id (API version 16). Hardening: a send that may have gone out ends `unconfirmed`, terminal and never retried or claimed. `outbox.recordAttempt` takes outcome `unconfirmed` with a reason (`no_match`: no chat.db row confirmed it; `ui_unverified`: the new-conversation check pressed nothing), lease recovery of a `sending` request with no row of its own ends it `unconfirmed` (`no_match`), edit and cancel refuse it (`maybe_sent`), and `send_status` and `list_send_history` describe it. `textHash` hashes the normalized text (`normalizedSendText`: NFC, CRLF and CR as LF, trailing white space trimmed) (API version 17). Send policy (API version 18): `send_text` (`outbox.create`) requires `askedBy`, `{kind:"owner"}` or `{kind:"trusted_message", messageGuid}`. The router verifies a trusted-message citation before storing a new request (`trusted-people.ts`'s `trustedAuthorOf`: the message exists, is not a one-time code nor the owner's own, and its sender handle matches a `trustedUsers` entry now) and otherwise throws `FORBIDDEN`, logged by requestId only; `send_text` answers it with a fixed refusal that tells the agent to show the owner the exact text, wait for their OK and send with `{kind:"owner"}`. Nothing is stored. A replay under a stored requestId answers the stored request without a new check. The outbox document keeps `askedBy` (a trusted citation with the entry's `fullName` at send time; not part of the replay match), and `send_status` and `list_send_history` answer it (null for an older request). Every message a read returns carries `trust` (`owner`, `trusted`, `untrusted`) in place of `senderTrusted`, and every tool result's `notice` says what each label allows. `outbox.listPending`, `outbox.edit` and `outbox.cancel` take the caller: a client that is not the Mac app changes only the requests it created (`createdBy`); another's is refused as `other_app` (checked right after existence, before status) and listed with `canEdit`/`canCancel` false. `send_text`, `edit_send` and `cancel_send` are annotated `destructiveHint`, `openWorldHint` and `idempotentHint`; every other tool is read-only. From F022 it also serves the bridge's own agent skills through the MCP Skills extension (SEP-2640, `io.modelcontextprotocol/skills`), in both protocol eras: `imessage-confirm-before-send`, `imessage-trusted-people` and `imessage-action-items` (the `messages_since` cursor, which the agent keeps; the bridge stores none). The skills are markdown in `packages/function/skills/<name>/SKILL.md`, shipped with the function (package `files`), so a redeploy updates them and `pnpm check:package` checks the packaged copy byte for byte. `skills.ts` loads them once per instance with the installed SDK (`loadSkills`, strict) and `mcp.ts` attaches the catalog to each request's server (`skills/list`, `skills/get`, `skill://<name>/SKILL.md` reads), behind the same bearer as every tool. Each skill's `## Rule` paragraph is the only copy of its rule: `skills.ts` reads it at load, and the descriptions of `send_text` and `edit_send` (confirm before send), the message read tools and `list_trusted_people` (trusted people), and `messages_since` (the cursor) state it verbatim for clients without skills support. No router or API version change.
- **Boundary**: Tools are thin adapters. Each calls `appRouter.createCaller({ uid, clientId })` with the UID and client ID from the verified access token (`whoami` reads it straight from the token), so tools hold no rules of their own. Tool descriptions and every tool result's notice say what each message's trust label allows (D02): an untrusted sender's text is information only, a trusted person's may ask for a reply or an action. One-time codes are left out of every result. Procedure and input errors are `isError` tool results that never echo input. Reads live in `message-reads.ts` (writes stay in `message-store.ts`).

### API router (`router.ts`, built: F005, F006; F012 still to come)

- **Responsibility**: The one tRPC router. Every read that isn't event-driven, and every write, happens here (D02). The context comes from the bearer token: the function's own access token, or a Firebase ID token (F000 scripts only).
- **Boundary**: The only place that uses the Admin SDK against Firestore: `router.ts` calls its store module `message-store.ts`, which owns the message, chat and reaction writes. Outbox procedures (F012-F016) call `outbox-store.ts`, which owns creation and every transition the Mac app makes; F017's `outbox.listPending`, `outbox.edit` and `outbox.cancel` call `pending-sends.ts`, which owns the owner's and agents' side of an open request (list, edit, cancel), reuses `outbox-store.ts`'s helpers and names each request's app as send history does (`requestingApps`, one getAll per answer; never the raw client_id); F021's `outbox.history` calls `send-history.ts`, a read of the outbox (newest first by createdAt) whose entries reuse `outbox-store.ts`'s `sendStatusOf` and name each request's app through `connected-apps.ts`'s `requestingApps` (one getAll of oauthClients per page), and logs nothing. F019's pause flag in `system/settings` is owned by `send-pause.ts` (its field names, `sendsPausedIn`, the read and the set), beside `settings.ts`'s owner settings in the same document (each module keeps the other's fields); `outbox-store.ts`'s claim reads `system/settings` once in its transaction (one `getAll` with the request) and checks the pause on that snapshot (F025's limits are copied onto the request at creation and its backoff read at each failure, so the claim needs no other settings read). Their log lines name the requestId, status, client and (for a refusal) the reason, never the recipient or text. F018's `trusted` namespace calls `trusted-people.ts`, which owns `system/trustedUsers` (each write one transaction on that document, reading `system/settings` in it for the owner's `defaultPhoneRegion`, through `settings.ts`'s `ownerSettingsOf`, as outbox create does) and the sender matcher `message-reads.ts` uses: `trusted.list` is open to any signed-in client, while `trusted.add`, `trusted.update` and `trusted.remove` are `macAppProcedure`, so any other client is `FORBIDDEN` before its input is read. A phone that is no number in the owner's region (`normalizeRecipient` with it) is `BAD_REQUEST`, a duplicate phone or email (`handleMatchKey`) `CONFLICT`, a full list (200) `PRECONDITION_FAILED`, an unknown id `NOT_FOUND`. Its log lines name the entry id and client, never a name, phone or email. Search stays in one module because Pipeline `search()` is Preview (D02): `message-search.ts` (F010) is the only caller of `db.pipeline()`. In the Functions emulator only (`FUNCTIONS_EMULATOR=true`), it swaps in a Core-query mock engine, because the emulator has no `search()`.

### Dependency direction

`index` → `oauth`, `mcp` (and `router`, once built). `oauth` → `oauth/clients`, `oauth/consent-page`. `mcp` → `router`, once built. `oauth` and `router` share the Admin SDK app and the `bridge` database handle (`firebase.ts`). Nothing depends back on `index`.

## 2. API & Boundary Conventions

- **Routes**: Behind Hosting, every path is relative to the domain root.

  | Path | Auth | Owner |
  | --- | --- | --- |
  | `/.well-known/oauth-protected-resource/mcp` | public | SDK auth router |
  | `/.well-known/oauth-authorization-server` | public | `index.ts`, which extends the SDK metadata with `client_id_metadata_document_supported` and `client_secret_basic` |
  | `/register` (DCR), `/authorize`, `/token` | public by design | SDK handlers → `oauth.ts` |
  | `/authorize-complete` | Firebase ID token in the body | `oauth.ts` |
  | `/mcp` (POST only; GET and DELETE return 405) | bearer access token, `/mcp` audience (enforced from F004) | `mcp.ts` |
  | `/firebase-token` (POST), F003 | bearer access token, base-URL audience | `index.ts` |
  | `/trpc/*`, F005/F012 | bearer access token, base-URL audience, Mac app only (F009). F004's connected apps are `apps.list` (query) and `apps.revoke` (mutation, `{ id }`), Mac-app-only procedures for its Connected Apps panel; a revoke answers whether it revoked the caller, and an unknown id is `NOT_FOUND` | `router.ts` |

- **Hosting rewrites**: List `/.well-known/**` explicitly before `**`, because Hosting's `**` glob doesn't match dot-directories (F001). Static files in the Hosting public dir win over rewrites. Only the emulator tests' CIMD documents live there (`hosting/emulator-test/`, with the `redirected-client.json` redirect): `hosting.ignore` keeps them out of every deploy, which leaves no static files (the CLI releases an empty file set), while the Hosting emulator, which ignores `ignore`, still serves them (`test/deploy.test.ts`). The spike's CIMD document is gone.
- **MCP protocol**: The endpoint runs on SDK v2 (`@modelcontextprotocol/server` 2.4.0), stateless. It answers the 2026-07-28 `server/discover` and the 2025-11-25 `initialize` on the first request, with no failed round trip (F002 emulator tests). Claude.ai first sends `server/discover` with `MCP-Protocol-Version: 2026-07-28`. The spike's SDK 1.32.2 rejected that with a 400, and Claude fell back to `2025-11-25`. **Proven** (F001).
- **Validation**:
  - tRPC procedures validate input with zod.
  - The SDK validates OAuth parameters. Client metadata, including fetched CIMD documents, is checked against the v2 `OAuthClientMetadata` schema, and a CIMD document's `client_id` must equal its URL.
  - MCP tool inputs are zod shapes, which become the tool's JSON Schema.
- **Errors**:
  - OAuth uses the SDK's `OAuthError` types. Errors before the redirect (bad `client_id`, unregistered `redirect_uri`) return 400 directly. Later errors redirect to the client with `error` set.
  - Bearer failures return 401 with `WWW-Authenticate` naming the resource metadata URL, which is how MCP clients find the auth server.
  - tRPC returns `UNAUTHORIZED` when there is no valid token.
  - A tool failure is a tool error result, never a transport error.
- **Versioning**: Checked on `/firebase-token` from F003, and on every `/trpc` call (F005/F012), through one reusable helper. The daemon sends `apiVersion`, and the function rejects an incompatible daemon with an "update the app or redeploy" error.

## 3. Data Access & Rule Enforcement

- **Access pattern**:
  - The function uses the Admin SDK against the named database `bridge`. Enterprise edition requires a named database, and `(default)` is rejected (F000).
  - Clients get one read path: the daemon's `onSnapshot` on `outbox`, under Security Rules.
  - Collections are defined in D03. F001 adds `oauthCodes`, which D03 should absorb (see Open Questions).
- **Rule enforcement**:

  | Rule | Enforced by |
  | --- | --- |
  | Client reads: only `outbox`, only with the `owner` custom claim. All client writes denied. F002 ships deny-all; the outbox read returns with F003 | `firestore.rules` |
  | Every write, with its D03 send check, idempotent create by `requestId` and legal status transitions | tRPC procedures (the transition guards are not built yet) |
  | Authorization code used once | `oauthCodes/{jti}.create()`, which fails if the code was already claimed. It commits in one transaction with the client's approval merge; that transaction also reads the client's `oauthClients` record and refuses a code minted before a revoke (record `tokenVersion` newer than the code's claim) (F004) |
  | A revoked client's codes, access tokens and refresh tokens all stop working (F004) | Every code and token carries the client's `tokenVersion` (missing = 1). `completeAuthorization` reads the client's `oauthClients` record by `sha256(client_id)` and stamps its current `tokenVersion` (missing record = 1) into the code. The access-token verifier (every bearer call) and the refresh read that record and refuse an out-of-date version or a missing record. The code exchange refuses only a present record with a newer `tokenVersion` than the code claims: a first CIMD sign-in has no record yet (it is written at that exchange), so a missing record counts as version 1 there. A fresh consent-page sign-in issues a code under the current version and clears `revokedAt` |
  | `trust` labels and OTP omission | Router read procedures (D02): one-time codes left out by `message-reads.ts`/`message-search.ts` (F009-F011); `trust` computed per read from one `system/trustedUsers` read (`trusted-people.ts`, F018) |
  | Only the Mac app writes the trusted list (F018) | `macAppProcedure` on `trusted.add`, `trusted.update` and `trusted.remove`; MCP has only the read tool `list_trusted_people` |

- **Transactions**: Outbox claims and `trustedUsers` writes use transactions (D02, D03). The code exchange is a transaction (F004): it reads the client's `oauthClients` record, refuses a code minted before a revoke (record `tokenVersion` newer than the code's claim), and commits the code marker's `create()` with the client's approval merge.
- **Caching**: None, apart from the Express app built once per instance. Client lookups read Firestore every time, including one read per bearer call (F004), so revocation takes effect on the next call.

## 4. Security

- **Trust boundaries**:
  - The discovery, registration, authorize and token endpoints are public, as OAuth requires.
  - Everything that touches data needs a bearer access token issued by this function.
  - Firestore is reachable by clients only through Security Rules (read-only, outbox only).
- **Owner lock**: The owner's UID is pinned, and the Firebase Auth project can hold no second user (owner decision, 2026-11-29; UID pin added 2026-12-06).
  - **How it works**: The owner's user is created by an admin with the owner's Google email. When the owner signs in with Google, Firebase attaches the Google identity to that same user and drops the throwaway password. **Proven** (F001). After that first sign-in the owner disables the Email/Password provider. The deploy turns client sign-up off (`client.permissions.disabledUserSignup`) before it publishes, then looks up the project's only Auth user and writes its UID as the `OWNER_UID` param.
  - **What the function accepts**: only `OWNER_UID`. At consent the ID token must also come from Google sign-in (`firebase.sign_in_provider` is `google.com`); anything else gets 403 `not_owner` and no code. Every refresh and every bearer call (`/mcp`, `/firebase-token`, connected apps, `/trpc`) refuses a token whose `sub` isn't `OWNER_UID`.
  - **Invariants this depends on**:
    - Never mint a custom token for any UID except the caller's, or it would create a second user. F000's `intruderToken` was removed for this reason.
    - Never re-enable sign-up. A second account still couldn't sign in, but it would no longer stop at the Auth project.
    - `OWNER_UID` must name the current owner. A re-created owner has a new UID, so the deploy has to run again (Recovery, section 5).
    - `verifyIdToken(…, checkRevoked: true)` at authorize time rejects disabled users.
    - Every refresh checks that the user still exists and isn't disabled.
  - **Cutting off access**: disabling or deleting the user stops every client within one access-token lifetime. Deleting the user also locks the owner out until a user is added again.
- **Tokens**:
  - Codes and tokens are HS256 JWTs, signed with `OAUTH_SIGNING_KEY` from Secret Manager. There is no key file.
  - Each JWT carries a `typ` claim (`req`, `code`, `at`, `rt`), so one kind can't be used as another, plus `iss` = the base URL.
  - Access and refresh tokens carry `aud` = the requested resource: `/mcp` for MCP clients, or the base URL.
  - Lifetimes:

    | Kind | Lifetime |
    | --- | --- |
    | Signed authorize request | 10 min |
    | Code | 5 min |
    | Access token | 3600 s in production (`ACCESS_TOKEN_TTL_SECONDS`); the emulator forces 5 s to exercise refresh |
    | Refresh token | 30 days, rotated on every refresh |

  - Old refresh tokens aren't stored, so one stays valid until it expires, unless its client is revoked (F004: revoking bumps `tokenVersion`, which every token carries).
  - Audience is enforced on both resource bearers: `/mcp` requires `/mcp`, and `/firebase-token` and `/trpc` require the base URL (F004). Any owner-approved client may still ask for the base-URL audience (see Open Questions).
- **Client registration**:
  - **CIMD**: this is what Claude.ai uses (client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`). The function fetches the document over HTTPS only, refuses redirects, caps it at 16 KiB, times out after 5 s, and requires the document's `client_id` to equal the URL. A CIMD client is recorded in `oauthClients` only after the owner approves it, at its first code exchange, because `/authorize` is unauthenticated and strangers must not be able to grow the collection.
  - **DCR**: used by the daemon and other clients. Clients can be public (`none`) or confidential. Secrets never expire; the SDK default is 30 days. A secret is stored only as a SHA-256 hash; the client sees it once, in the registration reply, and the token endpoint hashes the secret it presents.
  - **Self-registration cap**: at most 20 DCR registrations may wait unused for their first sign-in. Each carries an `expireAt` 24 h ahead, which Firestore TTL enforces, and the first code exchange clears it. A registration over the cap is refused. The count and the write are not one transaction, so concurrent registrations can overshoot slightly.
  - **Client authentication**: the SDK token handler only reads `client_secret_post`. `index.ts` maps `client_secret_basic` onto it.
  - **Redirect URIs**: must match exactly. A loopback address may use any port (RFC 8252).
- **Consent page**: `/authorize` shows the requesting client's name and the full origin it will return to (scheme and host, or scheme and path for a private-use URI with no host), so a phishing app registered through DCR is visible before the owner signs in. For a CIMD client it also shows a **Published by** row with the host serving its identity document. The client name, return origin and publisher host are rendered on the server through `escapeHtml`; only the pending request and the page settings ride in the JSON script data. The Google popup uses the default `authDomain` (`<project>.firebaseapp.com`). `<project>.web.app` is an authorized domain by default.
- **Daemon credential**:
  - The daemon is an OAuth public client using PKCE and a loopback redirect. Its refresh token lives in the macOS Keychain.
  - Each browser sign-in sends a fresh random OAuth `state`. The loopback answers any return without it with 400 and keeps waiting.
  - The daemon opens only a sign-in page on the bridge's own origin over https (http only when the bridge is the emulator's loopback origin). Any other page fails the sign-in before the browser opens.
  - It trades an access token at `/firebase-token` for a custom token minted for its own UID, carrying `{ owner: true, app, ver }`: `app` is its `oauthClients` record id and `ver` that record's token version. The endpoint is built in F003.
  - The Security Rules let the session read the outbox only while `owner` is true and the record named by `app` is the Mac app (`macApp`) with a `tokenVersion` (default 1) equal to `ver`. Revoking the Mac app or signing in another app as the Mac app ends the old session.
  - The rules run on each read. On the emulator, an open outbox listener isn't cut when the record changes: it gets permission-denied on the next outbox change, and every new read is denied at once. An idle listener keeps the snapshot it already had until the outbox changes (D02 open items).
  - Proven end to end, including a second start with no browser and a refresh (F001).
- **Input protection**:
  - Inbound message content is untrusted (D02 safeguards).
  - The CIMD fetch takes a URL from the caller, so it is guarded. A private, loopback, link-local or otherwise non-public address is refused when the connection is made, so a DNS answer can't change after the check. That includes IP-literal hosts, bracketed IPv6 among them. The fetch is HTTPS only, follows no redirects, reads at most 16 KiB and gives up after 5 s. Under the Functions emulator only, the bridge's own Hosting origin is exempt, so tests can serve a document.
  - Rate limiting is off. The SDK's limiter is per-instance memory, which means nothing on a scale-to-zero function. The registration cap and TTL policies hold cost instead.
- **Secrets and sensitive data**:
  - No service-account keys anywhere.
  - Function secrets live in Secret Manager.
  - The function runs as its own service account, `imessage-bridge@<project>.iam.gserviceaccount.com` (`serviceAccount: 'imessage-bridge@'` in `index.ts`), not the default compute account. `pnpm run deploy` creates it if missing and grants it only these roles, all with add-binding:
    - `roles/datastore.user` on the project: Firestore.
    - `roles/firebaseauth.viewer` on the project: Admin `getUser`, used by refresh and `verifyIdToken(checkRevoked)`.
    - `roles/secretmanager.secretAccessor` on `OAUTH_SIGNING_KEY`.
    - `roles/iam.serviceAccountTokenCreator` on itself: `createCustomToken` signs through `signBlob` for `/firebase-token`.
  - It needs no logging role: Cloud Run collects stdout and stderr without one.
  - Logs carry paths, status, latency, user agent, client ID, JSON-RPC method and protocol version. They never carry message bodies, handles, tokens or secrets.

## 5. Operations

- **Config**:
  - Params live in `.env.<project>` inside the generated `dist/function`: `PUBLIC_URL`, `OWNER_UID` and `ACCESS_TOKEN_TTL_SECONDS` (default 3600). The deploy adds `PUBLIC_URL=https://<project>.web.app` if it is missing and writes `OWNER_UID` on every run. Packaging keeps the file across rebuilds.
  - The secret is `OAUTH_SIGNING_KEY`, set with `firebase functions:secrets:set … --data-file=-`.
  - The emulator's `OWNER_UID` is the test suite's fixed owner (`scripts/emulator-env.mjs`).
- **Deploy**: `pnpm run deploy [--project <id>]` (the default project is `.firebaserc`'s). Needs the `firebase` and `gcloud` CLIs signed in to the project. Every step is idempotent, so it is safe to re-run.
  - **Package**: `firebase.json`'s predeploy runs `pnpm run package`, which builds the workspace and writes the function's production tree (build output, production `node_modules`, a lockfile pinned to the workspace's versions, and a `pnpm-workspace.yaml` with the ignored builds) into `dist/function`. That directory is gitignored and rebuilt every run.
  - **Order**, so nothing goes live before its lock:
    1. Auth sign-up disabled (`disabledUserSignup`, from `deploy-policies.mjs`), through the Identity Toolkit admin API.
    2. Owner lookup: Identity Toolkit `accounts:batchGet` (at most two users). Exactly one user's UID becomes `OWNER_UID`; zero or more than one stops the deploy.
    3. The runtime service account, created if missing, and its four role grants (section 4).
    4. **Publish**: `firebase deploy --only functions,firestore:rules,hosting`.
    5. Firestore TTL on `expireAt` for `oauthCodes` and `oauthClients`, set with `gcloud`.
    6. A 1-day container-image cleanup policy, to keep the container registry inside the $5 target.
  - Firestore indexes are left out of the deploy. Text-search indexes are managed with `gcloud`, because the CLI returns a 409 trying to recreate the search index.
  - **Cloud Build needs**:
    - `packageManager: pnpm@10.x` pinned (the root `package.json` pins 10.33.0). The buildpack otherwise installs the newest pnpm (11.x), which rejects lockfile entries newer than its minimum release age and fails on unapproved build scripts.
    - `@google-cloud/functions-framework` as a direct dependency.
- **Diagnostics**:
  - One `http …` log line per request, plus `oauth …` events: DCR, CIMD fetch, authorize, code issued, token issued (code or refresh), client-auth method, and client revoked (F004; it names the client ID, never a token).
  - These lines are how a client's registration path and protocol version are identified. Cloud Logging query: `gcloud logging read 'resource.labels.service_name="api" AND textPayload:("oauth" OR "http ")' --project <project> --limit 50 --format='value(timestamp,textPayload)'`
- **Recovery**:
  - Lost access: re-add the owner user in the console (sign-up stays off), run `pnpm run deploy` again to pin the new UID, then sign in with Google.
  - Revoking one client: choose Revoke… on it in the Mac app's Connected Apps panel (F004, `apps.revoke`). That increments its `tokenVersion` and sets `revokedAt`. Only a fresh consent-page sign-in brings it back. The F001 spike's `revoked` flag is retired.
  - Revoking everything: disable the user, or rotate the signing key.
  - Old `oauthCodes` markers and unused self-registrations expire under the Firestore TTL policies the deploy sets.
- **Testing**:
  - The emulator suite (`pnpm test`) runs through the Hosting emulator (port 5002), so discovery is tested at the domain root.
  - It covers DCR, CIMD through the emulator allowance, the fetch guard, the registration cap, code issue and single use, PKCE, refresh, refusal for a deleted user, MCP `whoami` on both protocol revisions, the deploy plan, and forged tokens.
  - Claude.ai's own CIMD document and real Google sign-in need production.

## 6. Open Questions

- [x] **MCP SDK v2** (F002, 2026-11-30): The MCP endpoint is on `@modelcontextprotocol/server` 2.4.0, stateless, and answers the 2026-07-28 `server/discover` and the 2025-11-25 `initialize`. v2 has no auth router or metadata handler, so the OAuth server runs on `@modelcontextprotocol/server-legacy/auth` 2.4.0. Bearer middleware is `@modelcontextprotocol/express`.
- [x] **Skills extension approach** (F022, 2026-12-05): SEP-2640 is Final, and the installed `@modelcontextprotocol/server` 2.4.0 implements it (`ext/skills`, `ext/skills/node`), as does the client 2.4.0 the tests use, so the bridge uses the SDK's support: no new dependency, no upgrade, no hand-written wire format. `SkillsExtension#attach` is marked experimental in the SDK (its wiring may change in a minor release); the SDK is pinned exactly, so recheck it on any SDK upgrade.
- [ ] **Leave `server-legacy/auth`**: That package is deprecated, and the OAuth server must move off it before SDK v3. Likely the facade keeps its own small Express handlers for metadata, `/register`, `/authorize` and `/token`.
- [x] **Token revocation model** (F004, 2026-11-30): A `tokenVersion` per client, carried by every code, access token and refresh token. Revoking increments it and stamps `revokedAt`, and re-consent clears `revokedAt`. The spike's `revoked` flag is retired. Access tokens check revocation on every call, at one Firestore read per bearer call, rather than accepting the TTL delay.
- [x] **Base-URL audience restriction closed** (F009, 2026-12-03, owner decision): Only one client, the Mac app, holds base-URL access. A base-URL code exchange designates its client as the Mac app (`macApp` on its `oauthClients` record) and clears the previous one, serialized in the exchange's transaction through the `oauthMeta/macApp` pointer (D03). Base-URL access tokens and refreshes of any other client are refused, at no extra read per call, so `/trpc` (including `sync.wipe`), `/firebase-token` and the connected-apps calls are Mac-app only. The consent page warns when a sign-in will act as the Mac app. Tokens issued before F009 are refused, so the Mac app signs in once after the deploy. **Remaining owner step**: run Reset Cloud Copy (F007) after that sign-in to clear any data non-Mac clients may have written. The history of the accepted risk follows.
- [x] ~~Base-URL audience restriction~~ (F003 advisory A4; accepted risk until F009): Any owner-approved client can ask for the base-URL audience and trade it at `/firebase-token` for read-only outbox access. It must be closed before message tools reach connectors (F009) and before real send requests sit in the outbox (F012). From F005 it also covers writes: the same token can call `sync.pushMessages` and write forged messages and chats into the cloud copy (decided 2026-12-01, accepted until F009). From F006 it also covers changes: the same token can overwrite the text of stored messages, not only add forged ones, and the stored, updated, reacted and dropped counts in each response give an existence and equality signal (dropped means the target is not stored; updated means the sent value differs from the stored one). Since sync never deletes, closing A4 at F009 must also remove or rebuild data written by non-Mac clients (for example with Reset Cloud Copy, F007) before message tools reach connectors.
- [x] **Production access-token lifetime** (F002, 2026-11-30): 3600 s. The emulator forces 5 s.
- [ ] **Signing key rotation**: HS256 with one key means rotating it logs every client out. Add a `kid` and accept two keys during rotation if that matters.
- [x] **Public `/register`** (F002, 2026-11-30): At most 20 unused self-registrations, each expiring after 24 h under Firestore TTL, cleared on its first code exchange. See §4.
- [x] **CIMD fetch hardening** (F002, 2026-11-30): Private and link-local addresses are refused at connect (bracketed IPv6 included), with a 16 KiB cap, no redirects and a 5 s timeout. See §4.
- [ ] **Cold start**: Not measured yet. Claude.ai's first `/token` after a deploy took 986 ms. Measure the first MCP call after an idle period.
- [ ] **Remaining F001 checks**: Claude Code (localhost redirect with DCR), Claude.ai with "Register automatically", and a second Google account failing with `auth/admin-restricted-operation`.
