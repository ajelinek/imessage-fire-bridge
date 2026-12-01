---
feature: connected-apps-and-revocation
fid: F004
status: implementing
---

# Connected Apps and Revocation (F004) — High-Level Design

## 1. Feature Overview

The menu-bar app now lists every app that has signed in to the bridge: Claude, ChatGPT, Claude Code and the Mac app itself. Each entry shows the app's name and when it last used the bridge. The owner can revoke any one app. A revoked app is signed out at once, while every other app keeps working, and it can come back only if the owner signs it in again on the consent page.

### In Scope

- **A connected-apps list in the menu**: While the Mac app is linked, its menu gains a "Connected Apps" section. Each connected app shows its name and when it was last used, and the running Mac app's own entry reads "this Mac". An app counts as connected when the owner has finished signing it in, has not revoked it since, and it was used within the last 30 days. Apps still waiting for their first sign-in, revoked apps and long-unused apps are left out. The last-used time updates whenever the app signs in or renews its access, so about hourly while in use. Layout, wording and refresh rules are in Key Constraints.
- **Revoke one app, including this Mac**: Each app's row has a "Revoke…" item, and a confirmation alert comes first. Revoking signs that one app out everywhere at once: everything it holds stops working, and none of it ever works again. Every other app is untouched. Revoking the Mac app from its own menu also signs it out immediately: it shows "Signed out" with "Sign In…" without waiting for anything to fail.
- **A revoked app is refused everywhere at once**: The moment the owner revokes an app, every request it makes is refused, whether it is a tool call, a request for outbox access or a call for the menu's list. The app is told it was signed out by the owner and must sign in again. This holds even for tokens that have not yet expired.
- **Signing a revoked app in again**: A revoked app can still open the consent page and use its existing registration, which matters for apps like Claude.ai that keep one fixed identity. Once the owner signs it in there, it works again and reappears in the list. Only the owner's fresh sign-in brings an app back.
- **The menu can list and revoke**: The Mac app asks the bridge for the list of connected apps and sends the revoke. These calls are open only to the Mac app, as the outbox-access call is today, and are folded into the bridge's main API when it arrives later (F005 or F012). The answers are in Key Constraints.
- **Connector tokens work only at the connector endpoint (F003 advisory A1/C6)**: A token issued for the Mac app can no longer be used for tool calls. Tokens issued for connectors keep working there. The Mac app never makes tool calls, and standard connectors already ask for the connector token, so no current app breaks.

### Out of Scope

- **Revoking everything at once, and rotating the signing key**: D04's recovery paths stay manual: disable the owner user, or rotate `OAUTH_SIGNING_KEY`. There is no "Revoke All" item.
- **Renaming apps, per-app permissions or scopes, and usage counts**: The list shows only the name, the last-used time and the connected date. Recording which app created each send request is F012's job (D10).
- **Cleaning up old records**: Pending registrations still expire under the existing 24-hour TTL. Revoked or long-unused records stay in `oauthClients` for troubleshooting. They are hidden from the list, not deleted. The F003 advisories A5/C3 (orphaned pending registrations) and A3 (a registration-only Keychain item) are not fixed here. F004 only keeps those records out of the list.
- **Restricting who may ask for the base-URL audience (F003 advisory A4)**: Accepted risk for now. Any owner-approved client can still ask for a base-URL token and trade it at `/firebase-token` for read-only outbox access. Only clients the owner approved on the consent page can do this, and there is no reliable way yet to tell the Mac app from other clients. **Owner: F009 (Chats, People and Threads)**. It must land before message tools reach connectors (F009) and before real send requests sit in the outbox (F012). It is recorded in D04 §6.
- **A window, the full status surface, settings and the setup guide**: The list lives in the native menu and adds no `BrowserWindow` (F019, F023-F026).
- **A revoked app's own error screens**: Each AI client decides how it shows a refused token or refresh, for example Claude.ai's "reconnect". The bridge only guarantees the standard OAuth errors.

---

## 2. Acceptance Criteria

- **Revocation is immediate and complete, and tokens work only where they belong**: After the owner revokes an app, its next `/mcp`, `/firebase-token` or list call gets 401 `invalid_token`, even though its access token has not expired. Its next refresh gets `invalid_grant`. An authorization code issued before the revocation and exchanged after it yields `invalid_grant`. On the emulator suite, this holds on the first call after the revoke, not after an access-token lifetime. Separately, a base-URL token used at `/mcp` gets 401, and an `/mcp` token used at the list or revoke call gets 401.
- **Other apps are untouched**: Revoking one app leaves every other connected app working without interruption. That includes a second registration with the same name, and the Mac app when another app is revoked. Their next call and their next refresh succeed. The revoke itself does not change their list entries or last-used times.
- **A revoked app gets no partial access, and coming back takes a fresh sign-in**: A revoked app's old access and refresh tokens never work again, even after the owner signs that same app in again. The new sign-in issues new tokens, and they work. Between the revocation and a new consent-page sign-in, everything the app holds gets only a sign-in failure. The F002 consent page and owner lock apply to the new sign-in unchanged.
- **The list is accurate**: An app appears after its first sign-in completes, never while its registration is pending. A registration from a "Sign In…" the owner never finished does not appear. A revoked app disappears and comes back after it signs in again. The last-used time moves forward after a sign-in or refresh. An app last used more than 30 days ago does not appear. The Mac app's own entry reads "this Mac". In the menu, a revoked app's row disappears once the bridge confirms the revoke. A failed revoke puts the row back and shows the failure alert.
- **Revoking this Mac signs it out cleanly**: Revoking the Mac app from its own menu leaves the menu showing "Signed out", "The bridge ended this sign-in." and "Sign In…". The outbox listener is closed, Firebase is signed out, and the Keychain item is gone. A later "Sign In…" registers anew. The list then shows the new registration as this Mac and does not show the old one.

### Key Constraints

- **Reuse the existing seams; no new dependency**:
  - Revocation model: revoking increments the record's `tokenVersion` and stamps `revokedAt` in one write. Every code, access token and refresh token carries the version it was issued under. Other apps' records and tokens are untouched. Revoking the Mac app from its own menu signs it out through F003's "sign-in ended" path: the link closes, Firebase signs out, and the Keychain item is deleted.
  - Refusals: the shared verifier reads the caller's `oauthClients` record on every `/mcp`, `/firebase-token`, list and revoke call. A token whose version is out of date, or whose record is gone, gets 401 `invalid_token`. A refresh or code exchange with an out-of-date version gets `invalid_grant`, whose description says the owner signed the app out. Re-consent: a revoked app opens the consent page with its existing registration, and the code exchange issues tokens under the current version, clears `revokedAt` and records the sign-in.
  - The bridge records `lastUsedAt` on the `oauthClients` record each time the app signs in or refreshes.
  - Endpoints: `GET /connected-apps` and `POST /connected-apps/revoke` sit behind the app bearer (base-URL audience) and the F003 API-version helper.
  - The `/mcp` bearer requires the `/mcp` audience (`expectedResource: mcpUrl`), as the app bearer already requires the base URL. The Mac app's base-URL token gets 401 at `/mcp`.
  - The revocation check goes in `BridgeOAuthProvider.verifyAccessToken`, `exchangeRefreshToken` and the code exchange (`packages/function/src/oauth.ts`). `/mcp` and the app bearer already share that verifier. The verifier and the refresh refuse a version that is out of date or a record that is gone. The code exchange refuses only a present record whose `tokenVersion` is newer than the code's claim. A first CIMD sign-in has no record yet (`approvedClientRecord` writes it at that exchange), so a missing record counts as version 1 there and the sign-in succeeds.
  - A code gets its version claim at mint time: `completeAuthorization` (`oauth.ts`) reads the client's `oauthClients` record, takes its current `tokenVersion` (missing record = 1) and stamps it in the code. A code minted before a revoke therefore fails at exchange with `invalid_grant`, and a code minted at re-consent carries the new version.
  - Record writes go through `clientRef` and `approvedClientRecord` (`oauth/clients.ts`). At every code exchange, that existing merge also writes `lastUsedAt`, `lastSeenAt` and the current `tokenVersion`, and clears `revokedAt`. `lastSeenAt` is written for CIMD clients today and is extended to all clients.
  - The endpoints reuse `appBearer` and `compareApiVersions` (`index.ts`, `api-contract.ts`). The A1 fix adds one option to the existing `bearer` in `index.ts`, plus a test.
  - On the daemon side, the menu extends the pure `menuFor` (`packages/daemon/src/menu.ts`), which stays unit-testable without Electron. Alert options also come from pure functions. The core (`app.ts`) gains a public entry point for two things that private methods do today: signing out with reason `bridgeEnded` (`endSignIn`) and refreshing the bridge session now.
  - The spike's `revoked` flag check in `getClient` is retired. A permanent flag would stop Claude.ai's fixed CIMD client ID from ever signing in again. D04's recovery note now describes the menu revoke.
- **Compatible with tokens already issued**: A token without a version claim, or a record without `tokenVersion`, counts as version 1 (D03's default). Apps already connected keep working after the deploy until they are revoked. The first revoke sets the version to 2.
- **Which records the list shows, and the times it returns**:
  - A record is shown when `expireAt` is absent (a finished sign-in; test that it is absent, not that it is in the past), `revokedAt` is absent, and its last-used time is within 30 days.
  - Last-used time: `lastUsedAt ?? lastSeenAt ?? createdAt`. CIMD records have no `createdAt`. DCR records written before F004 have no `lastSeenAt`.
  - Connected date (the most recent consent-page sign-in): `lastSeenAt ?? createdAt`. There is no `approvedAt` field, and none is added.
- **Endpoint contract** (owner-only, Mac-app-only):
  - Both endpoints accept only a valid, unrevoked access token for the base-URL audience, the same gate as `/firebase-token`. Both check the API version the way `/firebase-token` does: `apiVersion` is a query parameter on the GET and a JSON body field on the POST. A non-integer gets 400 `invalid_request`. A mismatch gets 409 `incompatible_api_version` with the bridge's version.
  - `GET /connected-apps` returns `{ apiVersion, apps: [{ id, name, lastUsedAt, connectedAt, isThisCaller }] }`, with times in epoch milliseconds. `id` is the opaque record ID: the 64-hex `sha256(client_id)` document ID. `name` is the registered `client_name`, or null.
  - `POST /connected-apps/revoke` with `{ apiVersion, id }`:
    - It answers 200 `{ revoked: id }` after one update that increments `tokenVersion` and sets `revokedAt`. An already-revoked record is revoked again and also gets 200, so revoking is idempotent.
    - An `id` that isn't 64 lowercase hex characters gets 400 `invalid_request`.
    - An `id` with no record gets 404 `not_found`. The update fails on a missing document, so nothing is created and no record is ever deleted.
    - The Mac app treats 404 like success. The app is gone either way, so there is no alert.
  - **API mismatch while linked**: A 409 on list or revoke happens only if the bridge is redeployed on a new API version mid-session. The Mac app logs both versions and treats the 409 like any other failed call: the list shows its failure row, and a revoke shows its failure alert. The link status does not change. F003's "update the app" or "redeploy the bridge" status appears the next time the link opens (an app start or a relink), because `/firebase-token` refuses it there.
- **The list carries no secrets**: The list returns only the fields above. It never returns client secrets or their hashes, tokens, redirect URIs or metadata URLs. Logs name the revoked client ID, never a token. Security Rules still deny every client access to `oauthClients` (D03).
- **Menu structure (Linked only)**: Outside Linked, every state renders exactly as in F003. F003's menu shape (a status line, a detail line, an optional action, a separator, then Quit) gains this section in the Linked state only:

  ```
  Linked                                              (disabled; F003)
  Bridge: <host>                                      (disabled; F003)
  ─────────────
  Connected Apps                                      (disabled plain label, not type 'header')
  Claude — used in the last hour                    ▸
      Connected Nov 3                                 (disabled)
      ─────────────
      Revoke…
  Claude Code (connected Nov 3) — used yesterday    ▸
  Claude Code (connected Nov 20) — used 4 days ago  ▸
  iMessage Fire Bridge for Mac — this Mac           ▸
  [state row, if any]                                 (disabled)
  ─────────────
  Quit iMessage Fire Bridge                  ⌘Q
  ```

  - Every app row is enabled and opens the same one-level submenu: a disabled "Connected <date>" line, a separator, then "Revoke…".
  - Order: the other apps, most recently used first. Ties sort by name A–Z, then by most recently connected. The this-Mac row is always last.
  - The tooltip and the icon do not change. A failed fetch never sets the attention icon.
- **Row text**:
  - Each other app's row reads `<display name> — <last used>`. Elapsed time is rounded down:

    | Elapsed since last use | Text |
    | --- | --- |
    | Under 1 h, or in the future | `used in the last hour` |
    | 1 h to under 2 h | `used 1 hour ago` |
    | 2 h to under 24 h | `used <n> hours ago` |
    | 24 h to under 48 h | `used yesterday` |
    | 48 h or more | `used <n> days ago` |

  - This Mac: `<display name> — this Mac`, a text marker with no checkmark, so VoiceOver reads it.
  - Duplicates: rows are grouped by trimmed display name. In a group, every row except this Mac's adds ` (connected <date>)` after the name. If two of those fall on the same day, they read ` (connected <date>, <time>)`. Rows that still collide are left as they are.
  - Display name: control characters and newlines are stripped, a name over 40 characters becomes its first 39 plus `…`, and an empty name becomes `Unnamed app`. The same display name is used in the row, the alerts and the "revoking…" row.
  - Dates use the system locale and time zone: short month and day (`Nov 3`), with the year when it isn't the current year. `<time>` is the system's short time. The pure function takes the formatter as an argument, and tests pin en-US and UTC.
- **States inside the Linked section**:

  | State | Section shows |
  | --- | --- |
  | Not linked (Signed out, Signing in, any Needs attention, API mismatch) | No section. The cached list is dropped when the app leaves Linked |
  | Linked, first fetch not back yet | Header + `Loading…` |
  | Loaded | Header + app rows |
  | Loaded, empty | Header + `No connected apps` |
  | First fetch failed | Header + `Couldn’t load connected apps`. The next trigger retries |
  | Refresh failed, list cached | Cached rows, still revocable, then `Couldn’t refresh connected apps` until the next success |
  | Revoke in flight | That row reads `<display name> — revoking…`, disabled, with no submenu |
  | List call got 401 | No error row. The core refreshes the bridge session now, and a successful refresh refetches the list. A refused refresh signs out as in F003 |

- **Revoke alert**: The alert is a `dialog.showMessageBox` with no window, called after `app.focus({ steal: true })`. It uses `type: 'none'`, because revoking deletes no data and the app can sign in again. Buttons are `['Revoke', 'Cancel']`, with `defaultId: 0` (Revoke is the default, like Empty Trash) and `cancelId: 1`. Only one alert shows at a time. "Revoke…" clicks while an alert is open are ignored.

  | Target | Message | Detail |
  | --- | --- | --- |
  | Another app | `Revoke “<name>”?` | `<name> is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again.` |
  | This Mac | `Revoke this Mac?` | `This Mac signs out of the bridge right away and stops receiving send requests. To link it again, choose Sign In… from this menu.` |

- **After a revoke**:
  - **Another app, success or 404**: the row drops from the cache, the menu rebuilds, and the list is fetched again.
  - **This Mac, success**: F003 sign-out with reason `bridgeEnded`. The menu shows `Signed out`, `The bridge ended this sign-in.` and `Sign In…`.
  - **401**: the core refreshes the bridge session and retries the revoke once, silently. A refused refresh signs out as usual.
  - **Any other failure** (network, server error, API mismatch): the row comes back, and an alert with a single `OK` button explains. There is no automatic retry. The list is fetched again after either result.

    | Failure | Message | Detail |
    | --- | --- | --- |
    | Offline (`net.isOnline()` false), another app | `Couldn’t revoke “<name>”` | `This Mac is offline, so <name> is still connected. Try again when the network is back.` |
    | Offline, this Mac | `Couldn’t revoke this Mac` | `This Mac is offline, so this Mac is still linked. Try again when the network is back.` |
    | Any other cause, another app | `Couldn’t revoke “<name>”` | `The bridge didn’t answer, so <name> is still connected. Try again in a moment.` |
    | Any other cause, this Mac | `Couldn’t revoke this Mac` | `The bridge didn’t answer, so this Mac is still linked. Try again in a moment.` |

- **When the list refreshes** (only while Linked): every result rebuilds the menu with `setContextMenu`. There is one fetch at a time, and the newest result wins. No new timer is added. In production this comes to about one fetch every 30 minutes, plus menu opens.
  - On becoming Linked: the first link and every relink.
  - After each successful bridge-session refresh. This uses the existing schedule, at half the token lifetime.
  - On `menu-will-show`.
  - After every revoke, whatever the result.
  - **Skip rule**: the session-refresh and `menu-will-show` triggers share one check. They skip when a fetch is in flight, or when the last fetch started less than 60 s ago. This stops the emulator's 5 s tokens from fetching every 2.5 s.
  - **Contingency, menu-will-show**: if the manual check finds that `menu-will-show` does not fire for a `Tray` `setContextMenu` menu in Electron 45, that trigger is dropped and the other three stay. No timer and no mouse-enter prefetch replaces it.
  - **Contingency, open menu**: rebuilds apply immediately. If the manual check finds that `setContextMenu` closes or flickers an open menu, rebuilds that arrive while the menu is open are held, and the latest one is applied on `menu-will-close`.
- **New strings** (all of them):
  - Section: `Connected Apps`, `Loading…`, `No connected apps`, `Couldn’t load connected apps`, `Couldn’t refresh connected apps`.
  - Row suffixes: ` — used in the last hour`, ` — used 1 hour ago`, ` — used <n> hours ago`, ` — used yesterday`, ` — used <n> days ago`, ` — this Mac`, ` — revoking…`, ` (connected <date>)`, ` (connected <date>, <time>)`.
  - Row and submenu text: `Unnamed app`, `Connected <date>`, `Revoke…`.
  - Alerts: the texts in the alert tables above, with buttons `Revoke`, `Cancel` and `OK`.
- **Cost stays inside the $5 target**: Checking every call adds one Firestore read per bearer call. Recording last use adds one write per sign-in or refresh. The menu fetches about 48 times a day. All of this is negligible at single-owner volume.
- **Automated tests run on the emulator suite only**: The emulator's 5-second access tokens make "before expiry" tests fast. These are manual checks:
  - In production, revoke Claude.ai from the menu. Its next tool call fails, and its reconnect flow opens the consent page.
  - In production, sign Claude.ai in again. Its new tokens work, and it reappears in the list.
  - Revoke this Mac from its own menu, then sign in again.
  - `menu-will-show` fires for a `Tray` `setContextMenu` menu in Electron 45. If it doesn't, apply the contingency above.
  - Calling `setContextMenu` while the menu is open doesn't close or flicker it. If it does, apply the contingency above.
  - A windowless `dialog.showMessageBox` comes to the front after `app.focus({ steal: true })` and takes keyboard focus. Return chooses Revoke and Escape chooses Cancel.
  - VoiceOver reads the section header, each row with its " — this Mac" or last-used suffix, the submenu items and both alerts.

---

## 3. User Journey

- **Owner opens the menu-bar menu while the Mac app is linked**
  - Under the F003 lines "Linked" and "Bridge: <host>", a "Connected Apps" section lists, for example, "Claude — used in the last hour", "Claude Code — used yesterday" and, last, "iMessage Fire Bridge for Mac — this Mac".
  - The app got the list from `GET /connected-apps` with its access token and API version. It fetched the list when it linked and again after its last session refresh, and opening the menu fetches again unless a fetch ran in the last 60 s.
  - The bridge reads `oauthClients`. It keeps only apps that finished a sign-in, aren't revoked and were used in the last 30 days. For each one, it returns the ID, name, last-used time, connected date and whether it is the caller.

- **Owner hovers Claude's row and chooses "Revoke…"**
  - The submenu shows "Connected Nov 3" above "Revoke…".
  - A native alert asks "Revoke “Claude”?" and explains that Claude is signed out right away until the owner reconnects it. The owner presses Revoke.
  - While the call runs, the row reads "Claude — revoking…". The app calls `POST /connected-apps/revoke` with Claude's ID. In one update, the bridge increments that record's `tokenVersion` and sets `revokedAt`.
  - Claude's row disappears and the list is fetched again. Every other entry stays as it was.

- **Claude tries to use the bridge again and gets a clear sign-in failure**
  - Claude's next `/mcp` call gets 401 `invalid_token` with the usual `WWW-Authenticate` header, because the verifier finds the token's version out of date.
  - Claude's refresh gets `invalid_grant` ("signed out by the owner; sign in again"), so Claude asks the owner to reconnect. No tool call succeeds in between.

- **Owner reconnects Claude from Claude's own settings**
  - The consent page and Google sign-in work exactly as in F002.
  - The code exchange issues tokens under the current `tokenVersion`, clears `revokedAt`, and records `lastUsedAt` and `lastSeenAt`. Claude works again and reappears in the menu's list. Its pre-revocation tokens still fail.

- **Owner revokes this Mac from its own menu**
  - The alert asks "Revoke this Mac?". After Revoke, the bridge revokes the record as above.
  - The app signs itself out at once through F003's existing path: the listener and Firebase sign-in close, the Keychain item goes, and the menu shows "Signed out", "The bridge ended this sign-in." and "Sign In…". The Connected Apps section is gone.
  - "Sign In…" registers anew and opens the consent page as in F003. The new registration then appears as this Mac.
