# Set up iMessage Fire Bridge

This guide takes you from nothing to a working bridge: your own Firebase project, the bridge deployed to it, the Mac
app built from source and running, and an AI client connected. Follow the steps in order. Replace every placeholder
in angle brackets with your own value:

- `<your-project-id>`: the Firebase project id you choose in step 1
- `<billing-account-id>`: your Google Cloud billing account

## 0. Before you start

Read these two points first. They are repeated where they matter.

- **Your messages are stored unencrypted in your own cloud.** The Mac app copies your Messages history into Firestore
  in your own Google Cloud project. Google encrypts it at rest, but it is not end-to-end encrypted: anyone with access
  to the project can read it.
- **Run the Mac app on one Mac only.** The bridge works with one Mac: signing in a second Mac takes over from the
  first, and two copies running at once could send the same text twice.

You need:

- A Mac signed in to Messages with your Apple account. This is the Mac that will run the app. It sends texts only
  while it is awake and online. For SMS, your iPhone also needs to be on, with Text Message Forwarding turned on for
  this Mac.
- Node 22 and pnpm 10. The repo pins `pnpm@10.33.0`; `corepack enable` gives you that version.
- The Firebase CLI (`firebase-tools`, tested with 15.18) and the Google Cloud CLI (`gcloud`). Neither is a project
  dependency, so install them yourself.
- A Google account with a billing account. The bridge needs the Blaze plan.

Get the code and install its dependencies:

```sh
git clone <repository-url> imessage-fire-bridge
cd imessage-fire-bridge
corepack enable
pnpm install --frozen-lockfile
```

Sign in both CLIs. The deploy uses your own user login for both.

```sh
firebase login
gcloud auth login
```

## 1. Create the project on the Blaze plan

```sh
firebase projects:create <your-project-id> --display-name "iMessage Fire Bridge"
gcloud billing accounts list
gcloud billing projects link <your-project-id> --billing-account <billing-account-id>
```

Linking a billing account puts the project on Blaze.

## 2. Enable the services

```sh
gcloud services enable firestore.googleapis.com cloudfunctions.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com run.googleapis.com \
  eventarc.googleapis.com iam.googleapis.com iamcredentials.googleapis.com identitytoolkit.googleapis.com \
  secretmanager.googleapis.com firebasehosting.googleapis.com \
  billingbudgets.googleapis.com cloudbilling.googleapis.com --project <your-project-id>
```

What each group is for:

- Firestore: the database.
- Cloud Functions, Cloud Build, Artifact Registry, Cloud Run and Eventarc: building and running the bridge function.
- IAM: lets the deploy create the function's own service account in step 9.
- IAM Credentials: lets the function sign the Mac app's sign-in tokens without a key file.
- Identity Toolkit: Firebase Authentication, the deploy's sign-up lock and its owner lookup.
- Secret Manager: holds the signing secret from step 7.
- Firebase Hosting: the bridge's public address, `https://<your-project-id>.web.app`.
- Billing Budgets and Cloud Billing: the budget alert in step 8.

## 3. Create the Enterprise database

```sh
firebase firestore:databases:create bridge --location us-central1 --edition enterprise --project <your-project-id>
```

- The database id must be `bridge`. The code and `firebase.json` both use that name.
- Enterprise edition is what gives the bridge full-text search, and Enterprise requires a named database.
- `us-central1` is where the function runs, so keep the database there too.

## 4. Create the search and query indexes

The deploy in step 9 leaves indexes out on purpose, so create them once now, on the new, empty database:

```sh
firebase deploy --only firestore:indexes --project <your-project-id>
```

This creates the indexes listed in `firestore.indexes.json`:

- Text search on message text and on chat names.
- Indexes for reading a thread, listing chats (all of them, or one person's), and finding sends by status and time.

Run this once. Once the search indexes exist, running it again fails with an HTTP 409, because the CLI tries to
recreate them. Index changes after that are made with `gcloud firestore indexes`.

## 5. Register a web app and choose your project

The bridge's sign-in page and the Mac app both use your project's web config. You don't copy it anywhere: once the
bridge is deployed, your Hosting site serves it at `https://<your-project-id>.web.app/__/firebase/init.json`, and the
sign-in page and the Mac app build read it from there. The web config is public by design (it ships in every Firebase
web page), so it is not a secret.

```sh
firebase apps:create web "iMessage Fire Bridge" --project <your-project-id>
firebase use --add <your-project-id>
```

`apps:create` registers the web app whose config your site serves. `firebase use --add` asks for an alias: enter
`default`. It saves your project in `.firebaserc`, which git ignores. The deploy (step 9) and the Mac app build
(step 10) use it when you don't pass `--project`. To skip this, pass `--project <your-project-id>` to both.

You don't edit any code or config files for your project.

## 6. Set up owner-only sign-in

The bridge accepts exactly one account: yours. The deploy in step 9 pins it by its user id (UID), and the bridge
refuses every other account. These steps are in the Firebase console, under your project:

1. **Authentication > Get started.**
2. **Sign-in method**: enable **Google** (the bridge's sign-in page signs in with Google only) and
   **Email/Password** (only so the console can add your user in the next step).
3. **Users > Add user**: enter the email of your Google account and a long random password that nobody keeps.
   When you first sign in with Google, Firebase links Google to this user, because the email matches.
4. **After your first Google sign-in** (step 13): go back to **Sign-in method** and disable **Email/Password**. Then
   check that **Users** lists exactly one account, yours.

Sign-up must be off, so no one else can create an account. The deploy in step 9 turns it off for you. The console
setting is **Authentication > Settings > User actions > Enable create (sign-up)**; it should end up unchecked.

`<your-project-id>.web.app` is an authorized sign-in domain by default, so there is nothing to add there.

## 7. Set the signing secret

The bridge signs every token it issues with `OAUTH_SIGNING_KEY`, kept in Secret Manager. Set it before the first
deploy:

```sh
openssl rand -hex 32 | tr -d '\n' | firebase functions:secrets:set OAUTH_SIGNING_KEY --data-file=- --project <your-project-id>
```

The value goes straight from `openssl` into Secret Manager. It is never printed or written to disk.

## 8. Set a $5 budget alert

```sh
gcloud billing budgets create --billing-project=<your-project-id> --billing-account=<billing-account-id> \
  --display-name="iMessage Fire Bridge \$5" --budget-amount=5USD --filter-projects=projects/<your-project-id> \
  --threshold-rule=percent=0.5 --threshold-rule=percent=0.9 --threshold-rule=percent=1.0
```

- You get an email at 50%, 90% and 100% of $5 a month.
- It is an alert, not a cap. Google does not stop spending when it fires.
- If it fails with `USER_PROJECT_DENIED` right after step 2, wait a few minutes and run it again.

The bridge is built to stay under $5 a month for one owner: the function scales to zero, and the deploy keeps only
one day of old container images.

## 9. Deploy the bridge

From the repo root:

```sh
pnpm run deploy
```

Or name the project explicitly: `pnpm run deploy --project <your-project-id>`.

The deploy does these steps, in this order:

1. **Turns off sign-up** in Firebase Authentication through the Identity Toolkit API, before anything is published
   (it reads your `gcloud` login for this).
2. **Pins you as the owner.** It looks up the users in Authentication and writes your UID as `OWNER_UID` into
   `dist/function/.env.<your-project-id>`, on every run. It also adds `PUBLIC_URL=https://<your-project-id>.web.app`
   and `ACCESS_TOKEN_TTL_SECONDS=3600` there if they're missing, so the publish never stops to ask for them. Access
   tokens last 3600 seconds; change `ACCESS_TOKEN_TTL_SECONDS` in that file to change it, and the deploy keeps your
   value.
3. **Sets up the function's own service account**, `imessage-bridge@<your-project-id>.iam.gserviceaccount.com`,
   if it doesn't exist yet, and grants it only what the bridge needs:
   - `roles/datastore.user`: reads and writes Firestore.
   - `roles/firebaseauth.viewer`: checks that your user still exists and isn't disabled.
   - `roles/secretmanager.secretAccessor` on `OAUTH_SIGNING_KEY`: reads the signing secret.
   - `roles/iam.serviceAccountTokenCreator` on itself: mints the sign-in token the Mac app reads your send queue with.
4. Runs `firebase deploy --only functions,firestore:rules,hosting`. Before publishing, Firebase runs
   `pnpm run package`, which builds the workspace and writes the function's source into `dist/function`.
5. Turns on Firestore TTL on `expireAt` for `oauthCodes` and `oauthClients` in the `bridge` database, so used sign-in
   codes and abandoned client registrations delete themselves.
6. Sets Artifact Registry to delete old function container images after 1 day
   (`firebase functions:artifacts:setpolicy --days 1 --force`).

The deploy stops at step 2 if Authentication has no users (add yours as in step 6) or more than one (delete the
extra accounts in **Authentication > Users**).

When it finishes it prints `deploy: <your-project-id> is live at https://<your-project-id>.web.app`.

Every step is safe to repeat, so you can run the deploy again at any time, for example after pulling new code. The
first deploy takes longer while Cloud Build sets up, and the Firebase CLI may ask to enable an API it needs.

## 10. Build and sign the Mac app

```sh
pnpm --dir packages/daemon run build:app --target prod
```

Run it after the deploy in step 9: the build reads your web config from the deployed site. If you skipped
`firebase use --add` in step 5, add `--project <your-project-id>`. Don't add a `--` before `--target`; the build
script rejects it.

The build:

- Compiles the app and packages it into `packages/daemon/out`. It prints the app's full path when it finishes, for
  example `packages/daemon/out/iMessage Fire Bridge-darwin-arm64/iMessage Fire Bridge.app`.
- Points the app at `https://<your-project-id>.web.app`, with the web config that site serves at
  `/__/firebase/init.json`. If the bridge isn't deployed yet, the build stops and says so.
- Signs the app ad hoc. To sign with your own certificate instead, set `BRIDGE_SIGN_IDENTITY` to an identity from
  `security find-identity -v -p codesigning`:

  ```sh
  BRIDGE_SIGN_IDENTITY='<identity>' pnpm --dir packages/daemon run build:app --target prod
  ```

- Locks the app down: it can't be run as plain Node or with a debugger, and it loads only its own code, checked
  against a hash, with your bridge's address packed inside. So no other program on your Mac can borrow the app's
  permissions or point it at another bridge.
- Installs a LaunchAgent at `~/Library/LaunchAgents/dev.imessage-fire-bridge.mac.plist` and starts the app.

The app is called **iMessage Fire Bridge**. It lives in the menu bar only, with no Dock icon.

To build without installing or starting anything, add `--no-install`. The LaunchAgent file is then written next to
the app instead.

Rebuilding is safe: the build stops the running app before it installs the new one.

## 11. Grant macOS permissions

Remember: run the app on one Mac only.

Open **System Settings > Privacy & Security** and allow the app at the path the build printed:

- **Full Disk Access**: needed to read your Messages database (`~/Library/Messages/chat.db`) and your contact names.
- **Automation > Messages**: needed to send texts. macOS asks the first time the app sends.
- **Accessibility**: only for the fallback send method. When a text to someone with no existing chat fails, the app
  opens a new conversation in Messages and presses Return for you, which needs this permission. macOS may also ask to
  let the app control System Events for this; allow it (**Privacy & Security > Automation**). Before pressing Return,
  the app checks that Messages is in front and shows exactly that recipient (the whole phone number or email, not just
  part of it) and your exact text. If not, it presses nothing, leaves the conversation open, and the send shows as
  **Unconfirmed** in the bridge panel's **History** tab. A send that runs into trouble after the check also shows as
  **Unconfirmed** and is never tried again, because Return may already have been pressed; check Messages to see
  whether it went. A locked screen or a missing Accessibility permission is caught before anything is pressed, so
  those sends are tried again later.

After granting Full Disk Access, restart the app so it picks it up:

```sh
launchctl kickstart -k gui/$(id -u)/dev.imessage-fire-bridge.mac
```

An ad hoc signed rebuild may get a new signature, so macOS may ask again or you may need to grant the permissions
again after a rebuild. The Permissions check in step 14 tells you which ones.

## 12. Start at login

The LaunchAgent from step 10 starts the app every time you log in. It also restarts the app if it crashes. Only one
copy runs at a time: opening the app again while it runs shows its menu instead of starting a second copy.

- **Quit** from the menu stops it until your next login.
- To stop it from starting at login, remove the job:

  ```sh
  launchctl bootout gui/$(id -u)/dev.imessage-fire-bridge.mac
  rm ~/Library/LaunchAgents/dev.imessage-fire-bridge.mac.plist
  ```

## 13. Sign in the Mac app

1. Click the bridge icon in the menu bar. It shows **Signed out**.
2. Choose **Sign In…**. The bridge's sign-in page opens in your browser, and the menu shows **Signing in…**.
3. Sign in with Google, using the account you added in step 6.
4. The menu shows **Linked** and **Bridge: <your-project-id>.web.app**.
5. Finish step 6: disable **Email/Password** and check that **Users** lists only you.

Once linked, the app starts copying your Messages history into Firestore, unencrypted, in your own project. The menu
shows its progress (**Loading history… N%**), then **Cloud copy up to date**.

## 14. Check your setup

Check the permissions from step 11. Choose **Open Bridge Panel…** from the bridge's menu and pick the **Permissions**
tab. It lists **Full Disk Access**, **Automation for Messages** and **Accessibility**, each **Allowed** or **Not
allowed**. A permission that isn't allowed says why the app needs it and has an **Open System Settings** button that
opens its pane. Allow the app there, then choose **Check Again**. Automation shows **Not checked yet** until Messages
is open; open Messages, choose **Check Again**, and allow the app if macOS asks.

If macOS takes away a permission while the app runs, the menu-bar icon shows its attention badge and the menu shows
**A permission was lost — Check Permissions…**, which opens the Permissions tab.

Then check that the bridge can send. Choose **Run Health Check…** from the bridge's menu (it's there whatever the
menu shows, signed in or not). Enter a phone number or email you control and choose **Run**. The tab shows the exact
text before anything is sent. The check sends that one test text through the bridge and shows its status until it is
delivered, fails, or runs out of time after 3 minutes. It sends nothing if you're signed out, if **Pause All Sends**
is on, or if the field is empty. A text that never went out is cancelled, so it can't go out later.

The menu shows **Linked**. After step 15, ask your AI client to send you a test text.

## 15. Connect an AI client

Your connector URL is:

```text
https://<your-project-id>.web.app/mcp
```

- **Claude.ai**: Settings > Connectors > Add custom connector, paste the URL, then sign in with Google on the
  bridge's page.
- **Claude Code**:

  ```sh
  claude mcp add --transport http imessage-fire-bridge https://<your-project-id>.web.app/mcp
  ```

  Then run `/mcp` in Claude Code, choose `imessage-fire-bridge`, and sign in with Google on the bridge's page.

Any MCP client that supports remote servers with OAuth connects the same way.

## Update to a new version

From the repo root, get the new code and deploy it, then rebuild the Mac app:

```sh
git pull
pnpm install --frozen-lockfile
pnpm run deploy
pnpm --dir packages/daemon run build:app --target prod
```

The rebuild stops the running app and starts the new one. macOS may take back permissions from a rebuilt app: open
the bridge panel's **Permissions** tab and allow again any permission it shows as **Not allowed** (see step 14).

If the menu shows **Needs attention: update the app**, the bridge is newer than the app: run the app build. If it shows
**Needs attention: redeploy the bridge**, the app is newer than the bridge: run `pnpm run deploy`.

## Cut off clients or regain access

**Cut off every client at once.** Use either of these:

- **Disable your user**: Firebase console > Authentication > Users, then disable your user. Every client, the Mac app
  included, loses access within one access-token lifetime (an hour by default), because each token refresh checks the
  user. Enable the user again to restore access.
- **Rotate the signing secret**: run the command from step 7 again to set a new value, then run `pnpm run deploy` so
  the function picks it up. Every token the bridge has issued stops working, so every client, the Mac app included,
  has to sign in again.

**Cut off one client.** In the Mac app's menu, choose **Open Bridge Panel…**, then on the **Connected Apps** tab
choose **Revoke…** on the client's row.
Revoking the Mac app, or signing in another app as the Mac app, also ends the old Mac app's Firebase link: its next
outbox read is refused.

**Regain access if your user is deleted.** Sign-up stays off, so after a delete nobody can sign in. To get back in:

1. Firebase console > Authentication > Users > Add user, with your Google email and a long random password nobody
   keeps (as in step 6). Enable **Email/Password** in **Sign-in method** first if you disabled it, and disable it
   again after step 3.
2. Run `pnpm run deploy`. The new user has a new UID, and the deploy pins it as the owner.
3. Sign in with Google.

The new user has a new id, so every client has to connect again: choose **Sign In…** in the Mac app, and reconnect
each AI client. Your messages and settings stay in Firestore.

Deleting your user also cuts off every client, but it locks you out until you add the user again. Disabling is the
safer choice.
