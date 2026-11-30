# D04 — Backend Architecture

**Last updated**: 2026-11-30
**Inputs**: [D01](D01-project-overview.md), [D02](D02-system-architecture.md), [D03](D03-common-data-model.dbml), spikes [F000](../features/F000-firebase-tech-spike/overview.md) and [F001](../features/F001-mcp-oauth-spike/overview.md) (evidence in `spike/FINDINGS.md`, steps in `spike/SETUP.md`)
**Scope**: The bridge function: its owners, entry points, auth, data access and operations. The daemon is a backend *client* here; its internals belong to its own design. **Proven** marks behaviour shown in production by F001; everything else is the confirmed design or a labelled proposal.

## 1. Backend Structure

**Approach**: One HTTPS Cloud Function (`api`, 2nd gen, Node 22, `us-central1`) holds every server-side concern (D02). Firebase Hosting fronts it: `https://<project>.web.app/**` rewrites to `api`, which gives the function a domain root. OAuth discovery (RFC 8414, RFC 9728) needs the `/.well-known/*` paths at the root, and the `cloudfunctions.net/api` URL can't provide that. **Proven** (F001).

The Express app is built on the first request and cached for the instance's lifetime, because function params and secrets only resolve at request time.

Code lives in `spike/src/functions` today. D02 places it in `packages/function`, with shared types in `packages/shared`.

### Entry and routing (`index.ts`)

- **Responsibility**: Builds the Express app. Mounts the auth router, the MCP endpoint, `/firebase-token` and tRPC. Logs one line per request.
- **Boundary**: Holds no business logic. It wires owners together and resolves config (`PUBLIC_URL`, `ACCESS_TOKEN_TTL_SECONDS`, the `OAUTH_SIGNING_KEY` secret).

### OAuth facade (`oauth.ts`)

- **Responsibility**: Makes the function its own OAuth 2.1 authorization server. It owns the `OAuthServerProvider` (authorize, code exchange, refresh, token verification), the client store (DCR records in Firestore, CIMD documents fetched on demand), and the `/authorize` sign-in page.
- **Boundary**: Built on the MCP SDK's auth router, metadata handler and bearer middleware. It issues and verifies tokens. It never touches message data.

### MCP adapter (`mcp.ts`)

- **Responsibility**: A stateless Streamable HTTP endpoint. Each request gets a fresh `McpServer` and transport, with JSON responses.
- **Boundary**: Tools are thin adapters. Each one calls `appRouter.createCaller({ uid })` with the UID from the verified access token, so tools hold no rules of their own. Tool descriptions mark message content as untrusted input (D02).

### API router (`router.ts`)

- **Responsibility**: The one tRPC router. Every read that isn't event-driven, and every write, happens here (D02). The context comes from the bearer token: the function's own access token, or a Firebase ID token (F000 scripts only).
- **Boundary**: The only place that uses the Admin SDK against Firestore. Search stays in one module because Pipeline `search()` is Preview (D02).

### Dependency direction

`index` → `oauth`, `mcp`, `router`. `mcp` → `router`. `oauth` and `router` share the Admin SDK app and the `bridge` database handle. Nothing depends back on `index`.

## 2. API & Boundary Conventions

- **Routes**: Behind Hosting, every path is relative to the domain root.

  | Path | Auth | Owner |
  | --- | --- | --- |
  | `/.well-known/oauth-protected-resource/mcp` | public | SDK auth router |
  | `/.well-known/oauth-authorization-server` | public | `index.ts`, which extends the SDK metadata with `client_id_metadata_document_supported` and `client_secret_basic` |
  | `/register` (DCR), `/authorize`, `/token` | public by design | SDK handlers → `oauth.ts` |
  | `/authorize-complete` | Firebase ID token in the body | `oauth.ts` |
  | `/mcp` (POST only; GET and DELETE return 405) | bearer access token | `mcp.ts` |
  | `/firebase-token` (POST) | bearer access token | `index.ts` |
  | `/trpc/*` | bearer access token | `router.ts` |

- **Hosting rewrites**: List `/.well-known/**` explicitly before `**`, because Hosting's `**` glob doesn't match dot-directories (F001). Static files in the Hosting public dir win over rewrites. The spike's CIMD document for the daemon lives there.
- **MCP protocol**: Claude.ai first sends `server/discover` with `MCP-Protocol-Version: 2026-07-28`. SDK 1.32.2 rejects that with a 400, and Claude falls back to `2025-11-25`. **Proven** (F001). The function should move to the v2 SDK (`@modelcontextprotocol/server`), which supports `2026-07-28`, to save that round trip (see Open Questions).
- **Validation**:
  - tRPC procedures validate input with zod.
  - The SDK validates OAuth parameters and client metadata (`OAuthClientMetadataSchema`, including for fetched CIMD documents).
  - MCP tool inputs are zod shapes, which become the tool's JSON Schema.
- **Errors**:
  - OAuth uses the SDK's `OAuthError` types. Errors before the redirect (bad `client_id`, unregistered `redirect_uri`) return 400 directly. Later errors redirect to the client with `error` set.
  - Bearer failures return 401 with `WWW-Authenticate` naming the resource metadata URL, which is how MCP clients find the auth server.
  - tRPC returns `UNAUTHORIZED` when there is no valid token.
  - A tool failure is a tool error result, never a transport error.
- **Versioning**: Proposed, per D02: every daemon call carries `apiVersion`, and the function rejects an incompatible daemon with an "update the app or redeploy" error. Not built yet.

## 3. Data Access & Rule Enforcement

- **Access pattern**:
  - The function uses the Admin SDK against the named database `bridge`. Enterprise edition requires a named database, and `(default)` is rejected (F000).
  - Clients get one read path: the daemon's `onSnapshot` on `outbox`, under Security Rules.
  - Collections are defined in D03. F001 adds `oauthCodes`, which D03 should absorb (see Open Questions).
- **Rule enforcement**:

  | Rule | Enforced by |
  | --- | --- |
  | Client reads: only `outbox`, only with the `owner` custom claim. All client writes denied | `firestore.rules` |
  | Every write, with its D03 send check, idempotent create by `requestId` and legal status transitions | tRPC procedures (the transition guards are not built yet) |
  | Authorization code used once | `oauthCodes/{jti}.create()`, which fails if the code was already claimed |
  | Revoked client gets no code and no refresh | `oauthClients` lookup by `sha256(client_id)`, refusing when `revoked` is set |
  | `senderTrusted` annotation and OTP omission | Router read procedures (D02); not built yet |

- **Transactions**: Outbox claims and `trustedUsers` writes use transactions (D02, D03). The code marker is a single `create()`, so it needs no transaction.
- **Caching**: None, apart from the Express app built once per instance. Client lookups read Firestore every time, so revocation takes effect immediately.

## 4. Security

- **Trust boundaries**:
  - The discovery, registration, authorize and token endpoints are public, as OAuth requires.
  - Everything that touches data needs a bearer access token issued by this function.
  - Firestore is reachable by clients only through Security Rules (read-only, outbox only).
- **Owner lock**: The lock is the Firebase Auth project itself, not a UID check (owner decision, 2026-11-29). It replaces D02's "accepts only the owner's Firebase UID".
  - **How it works**: Client sign-up is disabled (`client.permissions.disabledUserSignup`). The owner's user is created by an admin with the owner's Google email. When the owner signs in with Google, Firebase attaches the Google identity to that same user and drops the throwaway password. **Proven** (F001).
  - **What the function accepts**: any signed-in user, because no second user can exist.
  - **Invariants this depends on**:
    - Never mint a custom token for any UID except the caller's, or it would create a second user. F000's `intruderToken` was removed for this reason.
    - Never re-enable sign-up. That would open the bridge to any Google account.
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
    | Access token | 1 h by default (300 s in the spike, to exercise refresh) |
    | Refresh token | 30 days, rotated on every refresh |

  - Old refresh tokens aren't stored, so one stays valid until it expires (see Open Questions).
- **Client registration**:
  - **CIMD**: this is what Claude.ai uses (client ID `https://claude.ai/oauth/mcp-oauth-client-metadata`). The function fetches the document over HTTPS only, refuses redirects, times out after 5 s, and requires the document's `client_id` to equal the URL.
  - **DCR**: used by the daemon and other clients. Clients can be public (`none`) or confidential. Secrets never expire; the SDK default is 30 days. The spike stores secrets in plaintext, but the real function should store a hash.
  - **Client authentication**: the SDK token handler only reads `client_secret_post`. `index.ts` maps `client_secret_basic` onto it.
  - **Redirect URIs**: must match exactly. A loopback address may use any port (RFC 8252).
- **Consent page**: `/authorize` shows the requesting client's name and the host it will return to, so a phishing app registered through DCR is visible before the owner signs in. Dynamic values are embedded as JSON and set with `textContent`. The Google popup uses the default `authDomain` (`<project>.firebaseapp.com`). `<project>.web.app` is an authorized domain by default.
- **Daemon credential**:
  - The daemon is an OAuth public client using PKCE and a loopback redirect. Its refresh token lives in the macOS Keychain.
  - It trades an access token at `/firebase-token` for a custom token carrying `{ owner: true }`, minted for its own UID. That claim is what the Security Rules check.
  - Proven end to end, including a second start with no browser and a refresh (F001).
- **Input protection**:
  - Inbound message content is untrusted (D02 safeguards).
  - The CIMD fetch takes a URL from the caller. HTTPS only and no redirects, but private addresses aren't blocked yet (see Open Questions).
  - Rate limiting is off. The SDK's limiter is per-instance memory, which means nothing on a scale-to-zero function.
- **Secrets and sensitive data**:
  - No service-account keys anywhere.
  - Function secrets live in Secret Manager. The deploy grants the runtime service account access to `OAUTH_SIGNING_KEY`. The Token Creator role on itself lets it mint custom tokens.
  - Logs carry paths, status, latency, user agent, client ID, JSON-RPC method and protocol version. They never carry message bodies, handles, tokens or secrets.

## 5. Operations

- **Config**:
  - Params live in `.env.<project>`: `PUBLIC_URL` and `ACCESS_TOKEN_TTL_SECONDS`.
  - The secret is `OAUTH_SIGNING_KEY`, set with `firebase functions:secrets:set … --data-file=-`.
  - There is no owner param.
- **Deploy**: `firebase deploy --only functions,firestore:rules,hosting`.
  - Text-search indexes are managed with `gcloud`, because the CLI returns a 409 trying to recreate the search index.
  - **Cloud Build needs**:
    - `packageManager: pnpm@10.x` pinned. The buildpack otherwise installs the newest pnpm (11.x), which rejects lockfile entries newer than its minimum release age and fails on unapproved build scripts.
    - `@google-cloud/functions-framework` as a direct dependency.
    - An artifact cleanup policy (1 day), to keep the container registry inside the $5 target.
- **Diagnostics**:
  - One `http …` log line per request, plus `oauth …` events: DCR, CIMD fetch, authorize, code issued, token issued (code or refresh), client-auth method.
  - `spike/SETUP.md` has the Cloud Logging query. These lines are how a client's registration path and protocol version are identified.
- **Recovery**:
  - Lost access: re-add the owner user in the console (sign-up stays off), then sign in with Google.
  - Revoking one client: set `revoked` on its `oauthClients` doc.
  - Revoking everything: disable the user, or rotate the signing key.
  - Old `oauthCodes` markers need a Firestore TTL policy on `expireAt` (not set yet).
- **Testing**:
  - The emulator suite runs through the Hosting emulator (port 5002), so discovery is tested at the domain root.
  - It covers DCR, code issue and single use, PKCE, refresh, refusal for a deleted user, MCP `whoami`, `/firebase-token`, and forged tokens.
  - CIMD and real Google sign-in need production.

## 6. Open Questions

- [ ] **MCP SDK v2**: Move to `@modelcontextprotocol/server` (2.x) for protocol `2026-07-28`. Find where v2 keeps the auth router, metadata handler and bearer middleware before the function design. If they're gone, the facade keeps its own small Express handlers.
- [ ] **Token revocation model**: D03 proposes a `tokenVersion` on each client that every token carries. The spike checks a `revoked` flag only when the client is looked up (authorize and refresh). Pick one. Also decide whether access tokens should check revocation on every call (one Firestore read per MCP call) or accept the TTL delay.
- [ ] **Production access-token lifetime**: 1 h, the default, or shorter. Shorter means a revoked user is cut off sooner, at the cost of more refresh calls.
- [ ] **Signing key rotation**: HS256 with one key means rotating it logs every client out. Add a `kid` and accept two keys during rotation if that matters.
- [ ] **Public `/register`**: Anyone can create `oauthClients` docs. Decide on cleanup of unused registrations, or a cap, to protect cost.
- [ ] **CIMD fetch hardening**: Block private and link-local addresses, and cap the response size.
- [ ] **Cold start**: Not measured yet. Claude.ai's first `/token` after a deploy took 986 ms. Measure the first MCP call after an idle period.
- [ ] **Remaining F001 checks**: Claude Code (localhost redirect with DCR), Claude.ai with "Register automatically", and a second Google account failing with `auth/admin-restricted-operation`.
