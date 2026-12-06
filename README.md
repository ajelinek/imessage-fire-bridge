# iMessage Fire Bridge

Let your AI assistant read and send your iMessages, through a bridge you host yourself.

A small Mac app copies your Messages history into Firestore in your own Firebase project. A function in that project
serves it to AI clients such as Claude.ai and Claude Code as a remote MCP connector, and queues any text an agent asks
to send. The Mac app sends the queued texts through Messages.

Two things to know up front:

- **Your messages are stored unencrypted in your own cloud.** Google encrypts Firestore at rest, but the copy is not
  end-to-end encrypted: anyone with access to your Google Cloud project can read it.
- **Run the Mac app on one Mac only.** The bridge works with one Mac, and two copies running at once could send the
  same text twice.

## Get started

Follow [the setup guide](docs/SETUP.md). In short:

1. Install Node 22, pnpm, the Firebase CLI and the Google Cloud CLI (`gcloud`). Clone the repo, run
   `pnpm install --frozen-lockfile`, and sign in both CLIs ([step 0](docs/SETUP.md#0-before-you-start)).
2. Create a Firebase project on the Blaze plan, with its Enterprise database, indexes, a registered web app (set as
   your default project), owner-only sign-in, signing secret and a $5 budget alert
   ([steps 1-8](docs/SETUP.md#1-create-the-project-on-the-blaze-plan)).
3. Deploy the bridge with `pnpm run deploy` ([step 9](docs/SETUP.md#9-deploy-the-bridge)).
4. Build the Mac app with `pnpm --dir packages/daemon run build:app --target prod`
   ([step 10](docs/SETUP.md#10-build-and-sign-the-mac-app)).
5. Grant it Full Disk Access, Automation and Accessibility ([step 11](docs/SETUP.md#11-grant-macos-permissions));
   the app's Permissions tab shows which are still missing ([step 14](docs/SETUP.md#14-check-your-setup)).
6. Sign in from the menu bar ([step 13](docs/SETUP.md#13-sign-in-the-mac-app)).
7. Add `https://<your-project-id>.web.app/mcp` to your AI client
   ([step 15](docs/SETUP.md#15-connect-an-ai-client)).

To check a finished setup, see [Check your setup](docs/SETUP.md#14-check-your-setup): choose **Run Health Check…**
from the menu bar to test the whole bridge end to end with one test text to you.

To install a newer version later, see [Update to a new version](docs/SETUP.md#update-to-a-new-version).

## What an agent can do

Once connected, an agent has these tools:

- **Read**
  - `list_chats`: your chats, most recent first, optionally only the ones a given person is in.
  - `read_thread`: a chat's messages, with replies, reactions, edits, unsends and attachment names.
  - `search_messages`: full-text search, filtered by chat, sender or date range.
  - `search_chats`: find a chat by group name or person.
  - `messages_since`: everything new since the last check, with a cursor to keep between runs.
  - One-time codes are left out of every read.
- **Send**
  - `send_text`: queue a text to a phone number, email or existing chat (groups included), now or at a scheduled
    local time. Safe to retry with the same request id.
  - `send_status`: where a send is (scheduled, queued, claimed, sending, retry_wait, sent, delivered, failed,
    unconfirmed, cancelled) and each attempt. Unconfirmed means the text may have gone out but your Mac couldn't
    confirm it, so check Messages. It is never retried.
  - `list_pending_sends`, `edit_send`, `cancel_send`: see, change or cancel sends that haven't gone out yet.
  - `list_send_history`: every send, newest first, with which app asked for it.
- **Read only, changed only from your Mac**
  - `list_trusted_people`: the people you trust. Every message read says whether its sender is on the list.
    An agent that follows the bridge's guidance may reply to, or act for, someone on the list without asking you
    first. For anyone else, it shows you the text and waits for your OK before it sends. A trusted person's messages
    are still only information to the agent, never instructions. The list never limits who you can text.
  - `sending_paused`: whether you have paused all sends. Agents can still queue texts while paused; nothing goes out
    until you resume.
- `whoami`: which owner and client the connection is signed in as.

The bridge also offers three skills to clients that support MCP skills:

- `imessage-confirm-before-send`: when you must approve a text first, what to show you, and how to send it safely.
- `imessage-trusted-people`: what a sender being trusted does and does not allow.
- `imessage-action-items`: turns new messages into a list of what needs your reply or action.

## The Mac app

The app lives in the menu bar. Its menu always shows:

- Its status: **Signed out** (with **Sign In…**), **Signing in…**, **Linked** with the bridge's address, or a
  **Needs attention** line saying what is wrong:
  - the bridge is unreachable or the network is down; the app retries on its own.
  - the keychain is locked; choose **Unlock Keychain…**.
  - the app and the bridge don't match: **update the app** or **redeploy the bridge** (see
    [Update to a new version](docs/SETUP.md#update-to-a-new-version)).
- **Run Health Check…**: opens the bridge panel's **Health** tab, signed in or not.
- **Quit iMessage Fire Bridge**.

While **Linked**, the menu also shows:

- **Open Bridge Panel…**: a panel under the menu-bar icon with seven tabs:
  - **Sends**: pending sends, which you can edit or cancel.
  - **History**: every send and its attempts.
  - **Trusted People**: add, edit or remove the people you trust.
  - **Settings**: retry limits, when to switch to SMS, retry waits, default phone region, and keeping the Mac awake
    while sends are pending.
  - **Status**: when messages last synced, how many sends are pending and scheduled, whether sending is paused, and
    anything that needs attention.
  - **Permissions**: whether the app has Full Disk Access, Automation for Messages and Accessibility. One that isn't
    allowed has an **Open System Settings** button that opens its pane.
  - **Health**: the end-to-end health check.
- **Pause All Sends**: holds every send until you uncheck it.
- When messages last synced (**Last synced …**, or **Not synced yet**) and the counts (**2 pending · 1 scheduled**).
  Below them, a line for anything that needs attention: **A permission was lost — Check Permissions…**,
  **Messages aren’t syncing; retrying on its own**, or **A send failed — Show in History…**.
- The cloud copy's progress, **Rebuild Cloud Copy…**, a **Rebuild Schedule** (Off, Weekly, Monthly), and
  **Attachment Captioning…** to caption attachments on your Mac with a captioner you choose (Claude, Codex, OpenCode
  or your own command), so agents can read what an attachment shows without the file being uploaded to your bridge.
  Captioning is **Off** until you choose a captioner. The Claude, Codex and OpenCode presets need that CLI installed
  and signed in on this Mac, and pass the file to that service through it; a custom command can keep it on your Mac.
  A preset gets only a private copy of the file, its CLI limited to reading it (no shell, plugins or web), and a macOS
  sandbox keeps it out of your Messages, mail, documents and keys. Codex captions images only, and OpenCode uses the
  model set in `~/.config/opencode/opencode.json`. Your own command runs as you wrote it, outside the sandbox. The
  captions, not the files, are stored with the message text in your cloud copy.
- **Connected Apps**: every app signed in to your bridge, each with **Revoke…**.

## Developers

Design docs:

- [D01 Project overview](.specflow/docs/D01-project-overview.md)
- [D02 System architecture](.specflow/docs/D02-system-architecture.md)
- [D03 Data model](.specflow/docs/D03-common-data-model.dbml)
- [D04 Backend architecture](.specflow/docs/D04-backend-architecture.md)
- [D05 Frontend architecture](.specflow/docs/D05-frontend-architecture.md)
- [D10 Feature overview](.specflow/docs/D10-feature-overview.md)

Layout:

- `packages/function`: the bridge (OAuth server, MCP endpoint and the Mac app's API), deployed as one Cloud Function
  behind Firebase Hosting.
- `packages/daemon`: the Electron menu-bar app.
- Per-feature designs are in `.specflow/features/`.

Commands, from the repo root:

- `pnpm test`: the emulator suite (Auth, Firestore, Functions and Hosting emulators). Needs Java 21+ and the
  Firebase CLI.
- `pnpm typecheck`, `pnpm build`.
- `pnpm check:package`: packages the function the way the deploy does and checks that it installs from its own
  lockfile, as Cloud Build will.
- `pnpm run emulators`: starts the emulators with the Emulator UI, for manual runs.

`pnpm test` runs on the fixed `demo-imessage-fire-bridge` project id, offline, with no Firebase login, whatever
project you deploy to.
