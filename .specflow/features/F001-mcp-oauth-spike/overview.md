---
feature: mcp-oauth-spike
fid: F001
status: implementing
---

# MCP OAuth Spike (F001) — High-Level Design

## 1. Feature Overview

A working minimum version of the bridge's client authentication, deployed to the real project. F000 left it out: there, the client signs in with Google and trades the Google ID token straight for a Firebase custom token. F001 proves the D02 design instead. The function is its own OAuth 2.1 authorization server, Claude and the daemon are both OAuth clients of it, and only the owner's Google account gets a token. Claude connects from Anthropic's cloud, so the checks only count against a public HTTPS deployment.

### In Scope

- A public HTTPS base URL for the function at the root of a domain, through a Firebase Hosting rewrite (`https://<project>.web.app/**` → `api`). RFC 8414 and RFC 9728 discovery need the well-known paths at the domain root, which the `cloudfunctions.net/api` URL can't serve.
- The OAuth facade on the existing `api` function, built on the MCP TypeScript SDK's auth router:
  - Protected Resource Metadata and Authorization Server Metadata.
  - Dynamic Client Registration (DCR), with registered clients stored in `oauthClients`.
  - Client ID Metadata Documents (CIMD), fetched on demand.
  - An `/authorize` page that signs in with the Firebase Auth JS SDK's Google popup and shows which app is asking. The owner lock is the Auth project itself: client sign-up is disabled and the owner's user is created by an admin, so no one else can sign in (owner decision, replacing the `OWNER_UID` check).
  - Authorization codes, access tokens and refresh tokens as HS256 JWTs signed with a key from Secret Manager. No key file on disk.
- A stateless MCP endpoint (`/mcp`, Streamable HTTP, JSON responses) behind bearer auth, with two tools that call the existing tRPC procedures: `whoami` and `outbox_create`.
- A `/firebase-token` endpoint that trades an access token for the owner's Firebase custom token, and tRPC that accepts access tokens.
- A daemon-style CLI that runs the native-app flow (DCR or CIMD, PKCE, loopback redirect), keeps the refresh token in the macOS Keychain, then opens the outbox listener with the custom token. A second run must need no browser.
- Emulator tests of the whole flow, with the Google popup replaced by an emulator ID token.

### Out of Scope

- Real MCP tools beyond `whoami` and `outbox_create`.
- Scopes, consent storage, token revocation endpoints and a client-management UI. Per-client revocation is a `revoked` flag on the `oauthClients` doc, checked on refresh.
- Rate limiting. The SDK's in-memory limiter means nothing on a scale-to-zero function, so it is off.
- The Electron menu-bar app. The CLI stands in for the daemon's auth.

---

## 2. Acceptance Criteria

- **Discovery:** An unauthenticated `POST /mcp` returns 401 with a `WWW-Authenticate` header naming the Protected Resource Metadata URL. That document names the function as the authorization server, and its metadata lists the DCR endpoint, PKCE `S256`, and CIMD support.
- **Claude.ai connector:** Adding `https://<project>.web.app/mcp` as a custom connector in Claude.ai signs in through the `/authorize` page, and `whoami` returns the owner UID. The registration path Claude used (DCR or CIMD) and its auth method are recorded.
- **Claude Code:** `claude mcp add --transport http` against the same URL completes the same flow with a localhost redirect, and `whoami` works.
- **Owner lock:** With sign-up disabled, a second Google account can't sign in, so no code is issued. Google sign-in attaches to the console-created owner user. Deleting or disabling that user stops refresh. A bearer token signed with a different key, or for a different audience, gets a 401.
- **Refresh:** A client keeps working after its access token expires, by refreshing. The daemon CLI's second run gets a new access token from the Keychain refresh token without opening a browser.
- **Daemon path:** The CLI's access token buys a Firebase custom token at `/firebase-token`, and the outbox listener receives an item created by Claude's `outbox_create` call.
- **Cold start:** The first MCP call after the function has scaled to zero completes within the client's timeout. The time is recorded.
- **Emulator:** The automated flow passes: DCR, authorize as the owner, code exchange, single-use code, refresh, MCP `whoami`, `/firebase-token`, and the non-owner rejection.
- **Docs:** D02's open questions on the sign-in domain and the OAuth facade are closed or changed to match.

### Key Constraints

- `outbox_create` from Claude only writes a queued doc. Nothing sends, because no daemon is running.
- The signing key lives only in Secret Manager (and a gitignored `.secret.local` for the emulator).
- Setup steps are written down as they are done, as the next draft of the D01 setup guide.

---

## 3. User Journey

- **Owner deploys the function, the rules and the Hosting rewrite**
  - Enables Google and Email/Password sign-in, disables client sign-up, and adds a user with the owner's Google email.
  - Sets the signing key secret and deploys.

- **Owner connects Claude.ai**
  - Adds the connector URL. Claude discovers the metadata, registers itself, and opens `/authorize`.
  - The page shows the client's name and redirect host. The owner signs in with Google, and Claude receives a code and then tokens.
  - The owner asks Claude to call `whoami`, then `outbox_create`.

- **Owner connects Claude Code** the same way, and calls `whoami`.

- **Owner runs the daemon CLI**
  - The first run opens the browser once, stores the refresh token in the Keychain, gets a custom token, and prints outbox events.
  - The second run starts silently from the Keychain. An `outbox_create` from Claude shows up on its listener.

- **Owner tries a second Google account and a forged token**: the account can't sign in, and the token gets a 401.

- **Owner reviews the findings**, which list pass or fail per check, the versions, and the D02 changes.
