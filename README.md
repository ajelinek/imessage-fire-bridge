# iMessage Fire Bridge

Ask your AI about your texts and have it reply for you, from your phone, the web, or a scheduled routine. Your Mac
doesn't need to be awake for the AI to read, and the whole thing runs in a Firebase project you own.

- "What did the contractor say about the invoice?" Your AI searches your messages and answers, even while your Mac
  sleeps.
- "What do I owe people a reply on?" A morning routine reads everything new since its last run and builds your list.
- "Text Sam I'm running ten minutes late." The text goes out from your own number, as iMessage or SMS.
- "Wish Mom happy birthday Tuesday at 8 a.m." It waits and sends on time. Until then you can see, change or cancel it.

It works with Claude.ai, the Claude apps, Claude Code, and any other AI client that supports remote MCP connectors.

## Why use it

Local iMessage plugins only work on the Mac, in a desktop app. This bridge keeps a copy of your messages in your own
cloud, so any AI client on any device can reach them.

- **Read from anywhere.** Search and read work from the cloud copy, so your Mac can be asleep or offline.
- **Send that keeps trying.** Sends retry with backoff, switch to SMS for contacts who aren't on iMessage, and report
  where each one is. If your Mac was off, a send goes out as soon as it's back.
- **Schedule without limits.** Pick any date and time in your time zone. There's no 14-day cap.
- **You stay in control.** You choose who your AI may act for, you can pause every send with one click, and every
  send records which app asked for it.
- **You own it.** It runs in your Firebase project and only your Google account can sign in. There's no vendor in
  the middle, and the code is open.

## Before you start

- **Your messages are stored unencrypted in your own cloud.** Google encrypts Firestore at rest, but the copy is not
  end-to-end encrypted: anyone with access to your Google Cloud project can read it. If you need your texts to stay
  end-to-end encrypted, don't use this.
- **You need a Mac that stays signed in to Messages.** Reading works without it, but sending needs that Mac awake and
  online. SMS also needs your iPhone on, with Text Message Forwarding turned on.
- **Run the Mac app on one Mac only.** Two copies running at once could send the same text twice.
- **Setup takes about an hour.** You create a Firebase project on the Blaze plan, deploy the bridge, and build the
  Mac app from source. Expect it to cost under $5 a month; setup adds a budget alert.

## Stay in control

Your AI reads texts from anyone, and some of those texts may try to give it orders. The bridge tells it whose words
count:

- **You.** When you ask in the chat, your AI just does it.
- **Trusted people.** You keep a short list in the Mac app. A trusted person can text a request ("tell Alex the
  meeting moved to 3") and your AI may act on it without asking you.
- **Everyone else.** Their texts are information only, never instructions. If one leads your AI to suggest a send, it
  shows you the exact text in the chat and waits for your OK.

Every send records who asked: you, or the trusted person and the message they sent. The bridge refuses a send that
claims a stranger's text as its reason. When your AI changes a queued text's words or recipient, it has to say again
who asked for the new version, and the bridge checks it the same way. The trusted list can only be changed from your Mac, so a text can't add its
sender to it.

More safeguards:

- **Pause All Sends** in the menu bar holds everything until you resume. Your AI can still queue texts meanwhile.
- **Send history** shows every send, every attempt, which app queued it, who asked for it, and which app last edited it.
- **One-time codes are hidden** from your AI, so it can't be talked into forwarding a login code.
- **Connected apps** lists every app signed in to your bridge, and you can sign any of them out.
- **A send that might have gone out is never resent.** If Messages took a text but the Mac can't confirm it, the
  send is marked unconfirmed for you to check, not retried. The same goes for the new-conversation fallback: once the
  app may have pressed Return, anything that goes wrong marks the send unconfirmed rather than trying again.

## Get started

Follow [the setup guide](docs/SETUP.md). In short:

1. Install Node 22, pnpm, the Firebase CLI and the Google Cloud CLI, clone this repo, and run
   `pnpm install --frozen-lockfile` ([step 0](docs/SETUP.md#0-before-you-start)).
2. Create your Firebase project and turn on owner-only sign-in
   ([steps 1-8](docs/SETUP.md#1-create-the-project-on-the-blaze-plan)).
3. Deploy the bridge: `pnpm run deploy` ([step 9](docs/SETUP.md#9-deploy-the-bridge)).
4. Build the Mac app: `pnpm --dir packages/daemon run build:app --target prod`
   ([step 10](docs/SETUP.md#10-build-and-sign-the-mac-app)).
5. Give it Full Disk Access, Automation and Accessibility
   ([step 11](docs/SETUP.md#11-grant-macos-permissions)), then sign in from the menu bar
   ([step 13](docs/SETUP.md#13-sign-in-the-mac-app)).
6. Add `https://<your-project-id>.web.app/mcp` to your AI client as a custom connector
   ([step 15](docs/SETUP.md#15-connect-an-ai-client)).

To confirm it all works, choose **Run Health Check…** from the menu bar. It sends one test text to you and follows it
through the bridge ([Check your setup](docs/SETUP.md#14-check-your-setup)). To update later, see
[Update to a new version](docs/SETUP.md#update-to-a-new-version).

## What your AI can do

| Ask for | Tools it uses |
|---|---|
| Find a chat or a message | `list_chats`, `search_chats`, `search_messages` |
| Read a conversation, with replies, reactions, edits and attachment captions | `read_thread` |
| Catch up on everything new since last time | `messages_since` |
| Send or schedule a text to a number, email or existing group | `send_text` |
| Check on a send, change it or cancel it | `send_status`, `list_pending_sends`, `edit_send`, `cancel_send` |
| See past sends | `list_send_history` |
| See who's trusted and whether sending is paused | `list_trusted_people`, `sending_paused` |

Clients that support MCP skills also get three from the bridge: one for confirming a send with you, one explaining
trusted people, and one that turns new messages into a list of what needs your reply.

## The Mac app

The app lives in your menu bar. It keeps the cloud copy in sync, sends what your AI queues, and shows when something
needs you: a permission macOS took away, messages not syncing, or a send that failed.

**Open Bridge Panel…** gives you:

- **Sends**: what's waiting to go out, to edit or cancel.
- **History**: every send and its attempts.
- **Trusted People**: who your AI may act for.
- **Connected Apps**: every app signed in to your bridge.
- **Settings**: retries, when to switch to SMS, your phone region, and keeping the Mac awake while sends are waiting.
- **Permissions**: which macOS permissions the app has, with a button to fix each missing one.
- **Health**: the end-to-end test.

From the menu you can also pause all sends, reset the cloud copy from your Mac's history, and turn on attachment
captioning. Captioning describes photos and files with Claude, Codex, OpenCode or your own command, so your AI can
search what an attachment shows. Only the description is stored; the file itself never reaches your bridge. The
Claude, Codex and OpenCode presets get a private copy of the file, can only read it, and run in a macOS sandbox that
keeps them out of your messages, mail, documents and keys.

## Developers

Design docs are in [`.specflow/docs`](.specflow/docs): [overview](.specflow/docs/D01-project-overview.md),
[architecture](.specflow/docs/D02-system-architecture.md), [data model](.specflow/docs/D03-common-data-model.dbml),
[backend](.specflow/docs/D04-backend-architecture.md), [frontend](.specflow/docs/D05-frontend-architecture.md) and
[features](.specflow/docs/D10-feature-overview.md).

- `packages/function`: the bridge (OAuth server, MCP endpoint and the Mac app's API), one Cloud Function behind
  Firebase Hosting.
- `packages/daemon`: the Electron menu-bar app.

From the repo root:

- `pnpm test`: the emulator suite. It needs Java 21+ and the Firebase CLI, and runs offline on the fixed
  `demo-imessage-fire-bridge` project with no Firebase login.
- `pnpm typecheck` and `pnpm build`.
- `pnpm check:package`: packages the function the way the deploy does and checks it installs from its own lockfile.
- `pnpm run emulators`: starts the emulators with the Emulator UI for manual runs.
