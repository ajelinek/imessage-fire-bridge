# F000 Spike Findings

Results are filled in as each check runs. Emulator results do not count for search or
Enterprise-edition behaviour until the real project matches them.

## Acceptance checks

| Check | Env | Result | Evidence |
| --- | --- | --- | --- |
| Outbox item created through tRPC reaches the listener within 2 s | emulator | TBD | |
| Outbox item created through tRPC reaches the listener within 2 s | prod | TBD | |
| Status changes through tRPC reach the listener in order | emulator | TBD | |
| Status changes through tRPC reach the listener in order | prod | TBD | |
| Item created while the client was offline arrives on reconnect | emulator | TBD | |
| Item created while the client was offline arrives on reconnect | prod | TBD | |
| Listener survives custom-token ID token refresh (> 1 h run) | prod | TBD | |
| Direct client write to the outbox is denied | emulator | TBD | |
| Direct client write to the outbox is denied | prod | TBD | |
| Non-owner account read of the outbox is denied | emulator | TBD | |
| Non-owner account read of the outbox is denied | prod | TBD | |
| `search()` finds a seeded message by a body word with a chat filter | prod | TBD | |
| Editing a test message changes `date_edited` | mac | schema/aggregate evidence (F006) | `date_edited` exists and is set on edited rows; read from the schema and aggregate counts only, no message content. The owner's manual check is optional and not run |
| Unsending a test message changes `date_retracted` | mac | schema/aggregate evidence (F006): not as expected | `date_retracted` is set on no rows on this macOS; an unsent row has `date_edited`, no body and a retracted-parts entry in `message_summary_info`, so F006 detects an unsend as `date_edited` with no body. The manual check is not run |
| Delivery changes `date_delivered` | mac | schema/aggregate evidence (F006) | `date_delivered` is a change column F006 scans, with `date_read`; read from the schema only. The manual check is not run |
| Reading changes `date_read` | mac | schema/aggregate evidence (F006) | As `date_delivered` above. The manual check is not run |
| Tapback rows link to their target (`associated_message_guid` shape) | mac | schema/aggregate evidence (F006) | The target is `associated_message_guid` with any `p:<n>/` or `bp:` prefix removed; bare GUIDs also occur. Types 2000-2006 add and 3000-3006 remove; the emoji is in `associated_message_emoji`. Inline replies use `thread_originator_guid` (about 150 rows), not `reply_to_guid` (about 70% of rows). The manual check is not run |
| Chat GUID prefix on the current macOS | mac | TBD | |
| Send to a handle with an existing chat (chat method) | mac | TBD | |
| Send to a handle with no existing chat, and the method that worked | mac | TBD | |
| Bulk insert of >= 100,000 synthetic messages measured | prod | TBD | |
| Wipe-and-reload measured | prod | TBD | |
| Searches over the synthetic set measured | prod | TBD | |
| Cost extrapolated to 10^6 messages vs the $5-a-month target | prod | TBD | |
| D02 open questions closed or changed to match | docs | TBD | |

## Versions

- macOS: 27.0.1 (26A434)
- Node: 22.17.1
- firebase-tools: 15.18.0
- electron: 45.5.0 (echo app, dev only)
- firebase-admin: 14.5.1 (pinned; bundles `@google-cloud/firestore` 9.4.1, which provides `Pipeline.search()`)
- @google-cloud/firestore: 9.4.1 (pinned, imported directly for pipeline expression helpers)
- firebase-functions: 7.4.0
- firebase (JS client): 13.4.0 (the prod sign-in page loads the same version from the gstatic CDN)
- @trpc/server / @trpc/client: 11.32.2
- zod: 4.6.7
- typescript: 7.0.2

## Notes for D02

- Owner identity is a developer custom claim `{owner: true}` set only by the function when it mints
  the owner's custom token. The rules check the claim instead of templating the owner UID into them,
  which differs from D02's "owner UID in rules".

# F001 MCP OAuth Findings

| Check | Env | Result | Evidence |
| --- | --- | --- | --- |
| 401 + `WWW-Authenticate` names the PRM URL; PRM and AS metadata served at the domain root (DCR, S256, CIMD advertised) | emulator | PASS | `test/oauth.test.ts` |
| Same discovery checks | prod | PASS | curl against `https://imessage-fire-bridge.web.app`, 2026-11-29 |
| Deleted user's refresh token is rejected (`invalid_grant`); invalid ID token at authorize gets 401 | emulator | PASS | `test/oauth.test.ts` |
| Code is single use; wrong PKCE verifier rejected | emulator | PASS | `test/oauth.test.ts` |
| Access token works on `/mcp` (`whoami`); refresh gives a working token | emulator | PASS | `test/oauth.test.ts` |
| `/firebase-token` gives an owner-claim custom token that reads the outbox | emulator | PASS | `test/oauth.test.ts` |
| Forged token (other key) and refresh-as-access token get 401 | emulator | PASS | `test/oauth.test.ts` |
| Daemon CLI first run: DCR, browser sign-in, code, token, MCP `whoami`, `/firebase-token` | prod | PASS | Cloud Logging 2026-11-30T04:00:16-04:00:23Z: DCR `auth=none`, code to token 0.4 s, `/firebase-token` 200 |
| Daemon CLI second run (Keychain, no browser) | prod | PASS | 2026-11-30T04:02:24Z: `browser opened: false`, MCP connect 292 ms, `whoami` same UID, owner claim true |
| Daemon CLI run after the 300 s access token expired (refresh from Keychain) | prod | PASS | 2026-11-30T04:11:39Z: SDK got 401, refreshed (`tokens saved`, rotated refresh token), `browser opened: false`, MCP connect 534 ms |
| Daemon CLI with `--cimd` | prod | TBD | |
| Claude.ai custom connector: sign-in and `whoami` | prod | PASS | 2026-11-30T04:04:41-04:05:19Z. Claude offered CIMD ("Use Claude's published identity", detected from our metadata) and used it: client_id `https://claude.ai/oauth/mcp-oauth-client-metadata`, redirect `https://claude.ai/api/mcp/auth_callback`. Discovery and token calls come from `python-httpx`; MCP calls from `Claude-User`. Sign-in to tools took about 14 s, most of it the Google popup |
| Claude.ai `outbox_create` | prod | PASS | Item `Yrri0IYR2qYkFRba7eLj` (queued, `test@example.com`) written through tRPC and seen by the daemon CLI's owner listener |
| Claude.ai with DCR ("Register automatically") | prod | TBD | |
| Cause of the `400` on the first `POST /mcp` of each Claude.ai exchange | prod | FOUND | Claude first sends `server/discover` with `MCP-Protocol-Version: 2026-07-28`. SDK 1.32.2 only knows up to `2025-11-25`, returns 400, and Claude falls back to `2025-11-25` (`tools/call` 200). Harmless, but one extra round trip per exchange |
| Claude Code `claude mcp add --transport http`: sign-in and `whoami` | prod | TBD | |
| Second Google account can't sign in (sign-up disabled, `auth/admin-restricted-operation`) | prod | TBD | |
| Google sign-in attaches to the console-created email user (same UID) with sign-up disabled | prod | PASS | User `zMtT…yQi2` now has only `google.com`, `emailVerified: true`, and no password: Firebase dropped the throwaway password when Google took over the account |
| Clients keep working past the 300 s access-token TTL (refresh) | prod | PASS | Claude.ai refreshed on its own at 04:11:12Z (`oauth token issued (refresh)` for the CIMD client), then `tools/call` 200 |
| Cold-start latency of the first MCP call | prod | TBD | |
| `outbox_create` from Claude reaches the daemon CLI's listener | prod | PASS | Same item, on the CLI's first snapshot. Live delivery latency is F000's realtime check |

## Versions (F001)

- @modelcontextprotocol/sdk: 1.32.2 (server auth router has no CIMD support; the function fetches
  CIMD documents itself and adds `client_id_metadata_document_supported` to the metadata)
- express: 5.3.0, jose: 6.2.18, @google-cloud/functions-framework: 5.0.5

## Notes for D02

- **Public URL:** The function needs a domain root for RFC 8414/9728 discovery. The
  `cloudfunctions.net/api` URL can't serve `/.well-known/*` at the root. A Hosting rewrite does, and
  `<project>.web.app` is an authorized Firebase Auth domain by default, which closes the
  "Firebase sign-in on the function's domain" question. The rewrite needs an explicit
  `/.well-known/**` rule: Hosting's `**` glob doesn't match dot-directories.
- **Single-use codes:** D02 says codes are not stored. OAuth 2.1 requires single use, so the spike
  claims each code's `jti` once in `oauthCodes` (one write per sign-in). The real design needs a TTL
  policy on `expireAt`.
- **SDK gaps:** The token endpoint only reads `client_secret_post` (the function maps
  `client_secret_basic` onto it). DCR client secrets expire after 30 days by default (set to never
  here). The SDK's rate limiter is per-instance memory, so it is off.
- **Owner lock is the Auth project, not a UID check (owner decision, 2026-11-29).** Client sign-up is
  disabled and the owner's user is created by an admin, so the only user who can sign in is the owner.
  The function accepts any signed-in user. Consequences: the function must never mint a custom token
  for any UID but the caller's (F000's `spike.intruderToken` was removed for this reason), and
  re-enabling sign-up opens the bridge to anyone with a Google account. Refresh re-checks that the
  user exists and isn't disabled.
- **MCP SDK version:** `@modelcontextprotocol/sdk` 1.32.2 is the last 1.x. The v2 split packages
  (`@modelcontextprotocol/server` 2.4.0, 2026-10-23) support protocol `2026-07-28` and
  `server/discover`, which Claude.ai tries first. The real function should use v2 to skip the fallback
  round trip. Where v2 keeps the OAuth server helpers (auth router, bearer middleware) still needs checking.
- **Refresh tokens** rotate but aren't stored, so an old one stays valid until it expires (30 days).
  Per-client revocation is the `revoked` flag on `oauthClients`, checked when a client is looked up.
