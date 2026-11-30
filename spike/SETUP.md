# F000 Spike Setup

First draft of the D01 setup guide. The provisioning steps are written down as they are done.

## Provisioning (real project, done 2026-11-29)

Run as the project owner with `gcloud` and `firebase-tools` 15.18 logged in.

```sh
P=imessage-fire-bridge
BILLING=<billing account id>   # gcloud billing accounts list

# 1. Project + Firebase
firebase projects:create $P --display-name "iMessage Fire Bridge"

# 2. Blaze billing
gcloud billing projects link $P --billing-account $BILLING

# 3. APIs
gcloud services enable firestore.googleapis.com cloudfunctions.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com run.googleapis.com \
  eventarc.googleapis.com iamcredentials.googleapis.com identitytoolkit.googleapis.com \
  billingbudgets.googleapis.com cloudbilling.googleapis.com --project $P

# 4. Firestore Enterprise, Native mode. Enterprise REQUIRES a named database;
#    "(default)" is rejected with HTTP 400.
firebase firestore:databases:create bridge --location us-central1 --edition enterprise --project $P

# 5. $5 budget alert (50/90/100%). --billing-project is needed when gcloud's
#    default project is a different one; it can fail with USER_PROJECT_DENIED for a
#    few minutes after the APIs are enabled — retry.
gcloud billing budgets create --billing-project=$P --billing-account=$BILLING \
  --display-name="$P \$5" --budget-amount=5USD --filter-projects=projects/$P \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0

# 6. Let the function (2nd gen runs as the default compute SA) mint custom tokens
N=$(gcloud projects describe $P --format='value(projectNumber)')
SA="$N-compute@developer.gserviceaccount.com"
gcloud iam service-accounts add-iam-policy-binding $SA \
  --member="serviceAccount:$SA" --role=roles/iam.serviceAccountTokenCreator --project $P

# 7. Web app for the client SDK config
firebase apps:create web spike-client --project $P
firebase apps:sdkconfig WEB <appId> --project $P
```

Console only (no CLI): Authentication → Get started → Sign-in method → Google → Enable.
Then sign in once and record the owner UID (Authentication → Users).

## Prerequisites

- Node 22, pnpm 10, Java 21+ (Firestore emulator), and the Firebase CLI on `PATH` (tested with
  `firebase-tools` 15.18.0). The CLI is not a project dependency.
- `cd spike && pnpm install`

## Emulator runs

The Firestore emulator runs in **enterprise** edition (`firebase.json#emulators.firestore.edition`).
The CLI warns that this "does not match" `firebase.json#firestore`; that is a CLI quirk with the
array (named-database) form and can be ignored.

- Tests (builds, then runs scenarios 1-4 under `emulators:exec`): `pnpm test`
- Type check: `pnpm typecheck`; build the function into `lib/`: `pnpm build`
- Start the emulators for manual runs: `pnpm emulators`
- Emulator owner: the scripts pre-create a fixed auth-emulator user `spike-owner` with a linked fake
  Google identity, and `spike/.env.local` sets `OWNER_UID=spike-owner` for the functions emulator.

With `pnpm emulators` running, in another terminal:

- Listener: `pnpm exec tsx src/scripts/listen.ts`
- Rules probe (direct write and non-owner read must be denied): `pnpm exec tsx src/scripts/listen.ts --probe`
- Create an item: `pnpm exec tsx src/scripts/outbox.ts create <to> <text>`
- Change its status: `pnpm exec tsx src/scripts/outbox.ts status <id> claimed|sending|sent|failed|queued`
- Seed/wipe smoke test (search itself fails on the emulator):
  `pnpm exec tsx src/scripts/search-bench.ts --count 200 --chunk 100 --chats 5 --reload`

## Echo app

A minimal Electron window that mirrors `outbox` live. Its main process signs in as the owner and runs
the listener (the daemon's job); the window shows a table of docs, newest first, and a status line
(signed-in UID, last token refresh, listener state, last listener error). Changed rows flash briefly.
The listener resubscribes once after an error; the error stays in the status line.

1. `pnpm emulators` (auth, firestore, functions with the function loaded, and the Emulator UI).
2. In another terminal: `pnpm echo` (builds, then launches Electron against the emulators).
   Add `--env prod` to point it at the real project. Electron 45 downloads its binary on the first
   launch, not at `pnpm install`.
3. Add or edit a doc in the Emulator UI at http://127.0.0.1:4000/firestore/bridge/data under
   `outbox` (the UI bypasses rules), or run `pnpm exec tsx src/scripts/outbox.ts create <to> <text>`.
   The row appears in the window. Docs without `createdAt` are listed first.

## Real project runs

1. Owner UID: sign in once with Google (the localhost sign-in page opened by any `--env prod` script
   shows "Signed in as <uid>" even though the function then rejects the call, or read it from the
   Auth console), then put it where the deploy reads it:
   `echo "OWNER_UID=<uid>" > spike/.env.imessage-fire-bridge` (or answer the deploy prompt).
2. Search index: `firestore.indexes.json` declares a text index on `messages.body`
   (`searchConfig.textSpec` TOKENIZED / MATCH_GLOBALLY), deployed with the rules. The equivalent
   gcloud command, which also sets the language, is:
   ```sh
   gcloud firestore indexes composite create --database=bridge --collection-group=messages \
     --field-config=field-path=body,search-config='{"text-spec": {"index-specs": [{"index-type": "tokenized", "match-type": "match-globally"}]}}' \
     --search-index-options=text-language=en --async
   ```
3. Deploy from the repo root: `firebase deploy --only functions,firestore`
4. Scripts take `--env prod`. They call `https://us-central1-imessage-fire-bridge.cloudfunctions.net/api`
   unless `FN_URL` overrides it. Owner sign-in opens a localhost page that runs the Google popup.
   - Listener across a token refresh (leave it running for more than an hour):
     `pnpm exec tsx src/scripts/listen.ts --env prod`
   - Rules probe: `pnpm exec tsx src/scripts/listen.ts --env prod --probe`
   - Outbox writes: `pnpm exec tsx src/scripts/outbox.ts --env prod create <to> <text>`
   - Search and cost bench (synthetic data only):
     `pnpm exec tsx src/scripts/search-bench.ts --env prod --count 100000`, then
     `--reload` for wipe-and-reload, `--search-only` to repeat searches, `--wipe-only` to clean up.

## Mac checks (on the owner's Mac only)

The terminal needs Full Disk Access to read `~/Library/Messages/chat.db`. Both scripts open it
read-only.

- Chat GUID prefix report: `pnpm exec tsx src/scripts/mac/chatdb-probe.ts`
- Change-column and tapback watch: `pnpm exec tsx src/scripts/mac/chatdb-probe.ts --watch`, then edit,
  unsend, deliver, read and react to a test message.
- Send methods (only to the owner's own handles):
  `OWNER_HANDLES=<handle1>,<handle2> pnpm exec tsx src/scripts/mac/send-check.ts --method chat|participant|url --to <handle> --text <text>`
  The `url` method needs Accessibility permission for System Events.

## F001: MCP OAuth (real project, done 2026-11-29)

The function now fronts as its own OAuth 2.1 server at `https://imessage-fire-bridge.web.app`
(Firebase Hosting rewrites everything to `api`, so discovery sits at the domain root).

```sh
P=imessage-fire-bridge

# 1. Console: Authentication -> Get started -> Sign-in method: enable Google AND Email/Password.
# 2. Console: Authentication -> Settings -> User actions: turn off "Enable create (sign-up)"
#    (client.permissions.disabledUserSignup). No client can create a user from now on, by any provider.
# 3. Console: Authentication -> Users -> Add user: the owner's Google email and a throwaway password.
#    Admin creation still works with sign-up off. When the owner later signs in with Google, Firebase
#    attaches Google to this user (same email). This user is the only one that can ever sign in, and
#    the function treats any signed-in user as the owner: there is no OWNER_UID.
#    (Done here through the Identity Toolkit API with a random password nobody saw.)
#    <project>.web.app is an authorized domain by default.

# 4. Token signing key (HS256) in Secret Manager. Never printed or written to disk.
openssl rand -hex 32 | tr -d '\n' | firebase functions:secrets:set OAUTH_SIGNING_KEY --data-file=- --project $P

# 5. Function params (gitignored spike/.env.imessage-fire-bridge):
#    PUBLIC_URL=https://imessage-fire-bridge.web.app
#    ACCESS_TOKEN_TTL_SECONDS=300          (short, so client refresh gets exercised)

# 6. Keep container images from piling up, then deploy. Indexes are left out: the search index
#    from F000 was created with gcloud and the CLI 409s trying to recreate it.
firebase functions:artifacts:setpolicy --project $P --force
firebase deploy --only functions,firestore:rules,hosting --project $P
```

Lockout warning: with sign-up off, deleting the owner's user locks everyone out until a user is added
again (step 3). Deleting or disabling the user is also how to cut off every connected client: refresh
re-checks the user, so access ends within one access-token TTL.

Cloud Build gotchas hit on the first deploy:

- The Node buildpack installs the newest pnpm (11.x) unless `packageManager` pins one. pnpm 11
  rejects lockfile entries younger than its minimum release age and fails on unapproved build
  scripts. `package.json#packageManager` pins `pnpm@10.33.0`; `pnpm-workspace.yaml` holds the
  overrides and ignored builds in case the pin is dropped.
- The pnpm buildpack requires `@google-cloud/functions-framework` as a direct dependency.

### F001 runs

- Emulator tests (includes `test/oauth.test.ts`, through the Hosting emulator on port 5002): `pnpm test`
- Daemon-style CLI (DCR, PKCE, loopback redirect, Keychain, then `/firebase-token` and the listener):
  `pnpm exec tsx src/scripts/oauth-daemon.ts --env prod` — run it twice; the second run must not open
  a browser. `--cimd` registers through the hosted Client ID Metadata Document instead of DCR,
  `--reset` clears the Keychain item, `--once` exits after the first outbox snapshot.
- Claude.ai: Settings -> Connectors -> Add custom connector -> `https://imessage-fire-bridge.web.app/mcp`.
- Claude Code: `claude mcp add --transport http fire-bridge-spike https://imessage-fire-bridge.web.app/mcp`,
  then `/mcp` to authenticate.
- Evidence (which registration path each client used, auth method, latencies):
  `gcloud logging read 'resource.labels.service_name="api" AND textPayload:("oauth" OR "http ")' --project imessage-fire-bridge --limit 50 --format='value(timestamp,textPayload)'`
