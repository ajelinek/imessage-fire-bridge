---
feature: owner-locked-mcp-connector
fid: F002
status: todo
---

# Owner-Locked MCP Connector (F002) — High-Level Design

## 1. Feature Overview

The owner pastes the bridge's address into any standard AI client, such as Claude.ai or Claude Code, signs in once with their own Google account, and the client can use the bridge's tools. No one else can get in. This is the first production feature, so it also sets up the shared workspace, the emulator test suite, and the single deploy command that every later feature builds on. It moves the proven F001 spike code into production rather than rewriting it.

### In Scope

- **Zero-setup discovery**: A client that calls the bridge without signing in is pointed to the bridge's sign-in details, served at the root of the bridge's public address. Standard MCP clients, Claude.ai and Claude Code included, connect from the URL alone.
- **Client registration and consent**: A client registers either with its published identity or by registering itself. Before signing in, the owner sees a consent page showing the requesting app's name and the address it will return to. The bridge refuses to fetch a published identity from a private network address, and refuses oversized identity documents. Self-registrations are capped, so strangers can't run up cost.
- **Owner-only sign-in**: Only the owner's Google account can sign in. Any other account is refused and gets no token.
- **Staying connected, and being cut off**: Clients stay connected by refreshing their sign-in. Disabling or deleting the owner's account stops every client within one token lifetime.
- **Current and older protocol clients**: The bridge answers the latest MCP revision's (2026-07-28) discovery request directly, and still completes the older (2025-11-25) handshake. Neither kind of client gets a failed first request.
- **Workspace, test suite and deploy**: The shared production workspace and emulator test suite are set up for later features. One deploy command publishes the bridge, its security rules and its public address, and applies the expiry and cleanup policies that keep cost inside budget. The same sign-in and tool-call flow runs end to end on the emulator suite.

### Out of Scope

- **Product tools**: Message, thread, search and send tools are out. F002 exposes only a minimal identity tool, enough to prove a signed-in call works. The spike's `outbox_create` moves to F012.
- **Mac app sign-in**: The Mac app's sign-in, its Keychain credential, and the exchange of a client token for a live Firebase connection are out. They belong to F003.
- **Connected-apps list and per-app revocation**: Listing connected apps and revoking one app are out (F004). F002 only cuts clients off through the owner's account, as above.
- **Multiple owners and sharing**: There is no sign-up and no second user, and a second user is never supported.
- **In-memory rate limiting**: This is out, because it means nothing on a function that scales to zero. Cost is held by the registration cap and the cleanup policies instead.

---

## 2. Acceptance Criteria

- **First connect, no manual setup**: Adding the bridge URL as a connector in a client that has never seen it ends with a successful identity-tool call that returns the owner. The owner types nothing but the URL and signs in. On the emulator suite, this runs through the public-address layer, so discovery is tested at the domain root and not only on the function.
- **Codes, tokens and refresh behave correctly**: A sign-in code works once. A second use, or a use with the wrong PKCE verifier, is refused. A refresh token can't be used as an access token. A token signed with another key is rejected. After the access token expires, the client refreshes and keeps calling tools without the owner signing in again.
- **Cut-off is prompt and complete**: After the owner's account is disabled or deleted, no client can refresh, and no access token keeps working beyond one token lifetime. Signing in as a disabled user is refused at the consent step. No code is issued.
- **Hostile registration input is contained**: A published-identity URL that resolves to a private or link-local address, redirects, times out, or returns an oversized document, or whose declared identity doesn't match its URL, is refused with no registration created. Self-registrations beyond the cap are refused, and the registrations already stored are untouched.
- **One round trip for both protocol revisions**: A client that opens with the 2026-07-28 discovery request gets a valid answer on the first request. A client that opens with the 2025-11-25 handshake succeeds the same way. Both can then call the identity tool.

### Key Constraints

- **The owner lock is the Firebase Auth project, not a UID check**: Client sign-up stays disabled, and the owner's user is created by an admin. The bridge must never mint a token for any UID but the caller's. Nothing in the deploy may re-enable sign-up.
- **Automated tests use the emulator suite only, never the production project**: These checks are manual verification items on production, not automated gates:
  - Claude.ai connecting through its published identity, with no failed first request.
  - Claude Code connecting.
  - Real Google sign-in attaching to the admin-created owner user.
  - A real second Google account being refused.
- **Protocol and SDK**: MCP protocol revision 2026-07-28 (stateless, with `server/discover`), on the TypeScript SDK v2 split packages (`@modelcontextprotocol/server`), with a 2025-11-25 fallback.
- **Reuse**: Spike code (`spike/`) is moved and adapted, not rewritten, wherever it already proves the behavior.
- **Secrets**: The signing key lives only in Secret Manager (and a gitignored local file for the emulator). Logs never carry tokens, secrets, message bodies or handles.
- **Cost**: Stored single-use code markers and unused self-registrations must expire under Firestore TTL or cleanup policies applied by the deploy. Neither may grow without bound.

---

## 3. User Journey

- **Owner deploys the bridge with one command**
  - The command builds the workspace, then publishes the function, the Firestore rules, and the Hosting address that rewrites the domain root, including `/.well-known/**`, to the function.
  - It applies the TTL policy on single-use code markers and the cleanup policy for unused self-registrations.
  - Firebase Auth setup is unchanged from F001: sign-up is disabled, and the owner's user is created by an admin.

- **Owner adds the bridge URL as a connector in their AI client**
  - The client's first unauthenticated call gets a sign-in challenge that names the bridge's resource metadata. The client reads that metadata and the authorization server metadata from the domain root.
  - The client registers. Claude.ai uses its published identity, which the bridge fetches itself under the address, size and identity-match checks. Other clients register themselves, within the registration cap.

- **Owner reviews the consent page and signs in with Google**
  - The page shows the requesting app's name and the host it will return to before the owner signs in.
  - The bridge verifies the Google sign-in against the Auth project, rejecting disabled users. It then issues a single-use code, which the client exchanges, with PKCE, for an access token and a refresh token.

- **Owner uses the bridge's tools from the client**
  - A client on the latest protocol revision gets its discovery request answered first time. An older client completes the 2025-11-25 handshake instead.
  - Tool calls carry the access token. The identity tool confirms the caller is the owner.
  - When the access token expires, the client refreshes on its own. The bridge confirms the owner's account still exists and is enabled, then rotates the refresh token.

- **Owner keeps working across sessions without signing in again**
  - The client keeps calling tools through rotated refresh tokens, with no browser and no consent page.
