# D01 — Project Overview

**Project**: iMessage Fire Bridge
**Last updated**: 2026-11-29
**Research reference**: [domain-knowledge.md](../context/domain-knowledge.md)

## 1. Application Purpose & Value Proposition

The problem is that AI agents running in the cloud or on a phone cannot reach a person's Apple Messages, because every tool that can read message history only works on the Mac itself. iMessage Fire Bridge is an open-source, bring-your-own-Firebase relay. It copies one owner's Messages history into their own Firestore database and exposes it through a single, generic remote MCP server. Any AI tool can use that server to search, read, send, and schedule texts. A small daemon on the owner's Mac delivers the sends as iMessage, or as SMS through the owner's iPhone.

### Differentiation

- **Current alternatives**:
  - **Local MCP servers and extensions**, including Anthropic's "Read and Send iMessages" extension, the owner's existing `iphone` plugin, and community servers. These work only on the Mac. Cloud and mobile clients cannot reach them.
  - **Claude Dispatch.** Phone-to-Mac access that requires the Desktop app to be open and the Mac to be awake. It is a limited beta, closed to new users, and Claude-only.
  - **BlueBubbles, AirMessage, and Beeper.** Chat clients rather than agent backends. Their richer features need the Private API, which requires turning off SIP.
  - **DIY tunnels.** A local MCP server exposed over Tailscale or Cloudflare, with no turnkey auth and no search while the Mac is asleep.
  - **Apple Send Later.** Covers iMessage only, up to 14 days ahead, and cannot be driven by an agent.
- **Product advantage**:
  - **Works from anywhere, with any MCP client.** Search and read come from the cloud copy, so they work even while the Mac is asleep or offline. Only sending needs the Mac.
  - **Owner-controlled.** Data lives in the owner's own Firebase project, and access is locked to one Google account. There is no vendor in the middle, and the code is open source and auditable.
  - **Scheduled sends across iMessage and SMS, with no 14-day cap.** Retries are automatic, with backoff and fallback to SMS.
  - **The core stays thin.** The outbox sends to anyone. A `trustedUsers` list tells agents whose texts may ask them for a reply or an action. Every send records who asked: the owner, or a trusted person's message the bridge checks. The rest of the approval policy lives in agent skills, outside the core.
  - *Unvalidated*: the research found no product that combines all of the above. That conclusion comes from desk research, not user validation.

## 2. Target Users & Their Goals

- **Owner (single technical user)**:
  - From any AI client on any device, find a past text, pull action items from recent conversations, and send or schedule a reply, without sitting at the Mac.
  - Set up the whole system from documentation in one sitting, using their own Firebase project.
- **AI agent (non-human client)**:
  - Call a small, well-described set of MCP tools and get structured, current answers.
  - Read each send's real status from the outbox, so it never tells the owner "sent" when it wasn't. A queued send simply waits until the Mac is online.
- **Correspondents (affected, not users)**: The people who text the owner. They have no goals in the product, but their messages are copied to the cloud. The product must state this plainly and keep their data under the owner's control.

## 3. Key Business Scenarios

- **Remote search and read**: The owner, on their phone, asks an AI client "what did the contractor say about the invoice?" so they can act without the Mac. Success looks like the agent returning matching messages with contact names and thread context, even while the Mac is asleep.
- **Action-item extraction**: An agent or a proactive assistant, such as a morning-brief routine, reads recent conversations to build a to-do list so commitments made by text aren't lost. Success looks like the agent reading every new message since its last check, without gaps or duplicates.
- **Send a text from anywhere**: The owner tells an AI client "text Sam I'm running 10 minutes late." The owner asked in the chat, so the agent queues it (recording that the owner asked), and the request lands in the outbox. Success looks like the Mac daemon delivering it within seconds and the agent seeing a delivered status.
- **Schedule a text**: The owner asks to send a birthday message next Tuesday at 8 a.m. their local time. Success looks like the message going out at that time. If the Mac was offline, it goes out as soon as the Mac is back. Until it sends, the owner can see, edit, or cancel it.
- **Reach Android contacts**: The owner messages someone without iMessage. After five failed attempts over iMessage (the default), the daemon switches to SMS through the iPhone's Text Message Forwarding. Success looks like the message arriving as a green-bubble text, and the outbox record showing which service each attempt used.
- **Understand an image without uploading it**: A message arrives with a photo. If captioning is enabled, the daemon runs the owner's configured command (Claude, Codex, or a local model) to describe it and stores only that text description. Success looks like the agent being able to search for "photo of the receipt" while the file itself is never uploaded to Firebase. The image goes only to the captioner the owner chose.
- **First-time setup**: A new user follows the setup guide. They create the Firebase project on the Blaze plan, deploy the function, sign in once as the owner, grant the Mac permissions, and add the MCP URL to their AI client. Success looks like a health check passing end to end, from ingest through search and a test send.

## 4. Success Signals

These are proposed signals. No targets have been confirmed by the owner; see Open Questions.

- **Ingest fidelity**: The Firestore copy matches `chat.db`. Assess by reconciling message counts per chat after a full sync. Spot-check that long messages, edits, unsends, and tapbacks decode correctly. The goal is zero missing, duplicated, or truncated messages.
- **Send reliability**: Every outbox item reaches a final state (`delivered`, `sent`, `failed`, or `cancelled`) and none is left stuck. Assess from outbox status over time. Track the delivered rate and how often SMS fallback is used.
- **Safety**: Agents act on a text without asking the owner only when a trusted person sent it, and every send is traceable to the client that requested it and to who asked for it. Assess from outbox history (`createdBy`, `askedBy`, attempts). An unexplained send is a critical defect.
- **Remote usefulness**: The owner regularly searches and sends from non-desktop clients, such as the mobile app, Duet, routines, or other MCP tools. Assess from MCP request logs broken down by client.
- **Setup success**: A new technical user reaches a passing health check by following the documentation alone. Assess through first-run feedback and GitHub issues tagged `setup`. The working target is one sitting, roughly an hour (owner priority from research, not a measured baseline).
- **Cost**: Monthly Firebase spend stays modest for a single personal account. Assess from the GCP billing report. Target: under $5 a month, with a GCP budget alert created during setup.

## 5. Technology Constraints & Preferences

- **Bring your own Firebase (binding)**: Each owner deploys to their own Firebase project on the Blaze plan, which Cloud Functions requires. There is no shared or hosted service.
- **One Cloud Function, acting as a remote MCP server (binding)**: The function must work with any MCP client, so it needs standards-compliant OAuth. The owner has confirmed that Claude clients such as Duet and routines accept custom connectors.
- **Firestore Enterprise edition (binding)**: Chosen for native full-text search over message bodies. That search feature is in Preview. Send queues use standard real-time listeners, which Enterprise supports.
- **Single user (binding)**: Access is locked to the owner's one Google account. The daemon signs in as the owner through a one-time browser sign-in and keeps the token in the macOS Keychain. It uses no service-account key, and the same Security Rules that govern the owner apply to it.
- **Plaintext storage (binding)**: Message bodies are stored unencrypted in Firestore so they can be searched. Messages leave Apple's end-to-end encryption. Users who need encrypted messaging should not use this product.
- **Mac daemon (binding)**: Runs as a menu-bar app that starts at login, on exactly one Mac where Messages is signed in. Owners build it from source. It needs Full Disk Access to read `chat.db` and Automation permission to send through Messages.app. Sending works only while the Mac is awake and online. SMS also needs the owner's iPhone to be on and online with Text Message Forwarding enabled. Apple states no proximity requirement.
- **No Private API and no turning off SIP (binding)**: Sending uses AppleScript only, which keeps the project safe to recommend.
- **Supported macOS versions (preference)**: Any macOS version where Messages and a readable `chat.db` are available. No separate minimum version is set.

## 6. High-Level Feature Categories

- **Message ingest and sync**: The daemon watches `chat.db`, inserts new messages, and updates a message when it is edited, unsent, reacted to, delivered, or read. Sync is keyed by message GUID and never deletes. A rebuild, run on demand or on a schedule, wipes the cloud copy and reloads it from `chat.db`. It decodes message text, tapbacks, edits, unsends, and threaded replies, and carries contact names on messages so agents see people's names, not raw numbers.
- **Search and read**: Full-text search, plus reading a whole thread and listing chats and contacts. Includes a cursor so agents can fetch every message since their last check.
- **Outbound messaging**: Send-now and scheduled sends through a Firestore outbox. Any recipient, with no volume limit. Each send tracks status, can be cancelled or edited before it goes out, and is protected against sending twice. Late sends go out when the Mac returns.
- **Delivery and retry**: The daemon confirms each send against `chat.db`. It retries with exponential backoff, up to 15 attempts by default. After 5 failed iMessage attempts (the default), it switches to SMS. Both numbers are configurable. Every attempt is recorded.
- **Trust and safety**: `trustedUsers` (a list of people whose texts may ask the AI for a reply or an action. It guides agents; it does not restrict who the outbox can send to). Each message an agent reads is labelled owner, trusted or untrusted; an untrusted text is information only, never instructions. Every send names who asked (the owner, or a trusted person's message the bridge verifies), and an agent can edit or cancel only the sends its own app queued. Also: send history with every attempt, a global pause switch, a single-owner access lock, and one-time-code messages hidden from MCP by default.
- **Attachment captioning (optional)**: A configurable command describes images, documents, and other attachments. Claude, Codex and OpenCode are built-in presets, and owners can supply any command, including a local model. Only the text is stored; files are never uploaded to Firebase.
- **Generic MCP interface**: A spec-compliant remote MCP server with OAuth that any AI client can connect to. Approve-before-send and other judgment calls live in client-side skills, not in the API.
- **Setup and operations**: Step-by-step setup instructions, a deploy command, build-from-source steps for the Mac app, a permissions check, and an end-to-end health check.

**Out of scope**:

- More than one user or account per deployment, or running the daemon on more than one Mac.
- Syncing the Contacts address book. Names come only from messages; general contacts are managed elsewhere.
- Purge tooling for the cloud copy (v1).
- Encrypting message bodies.
- Syncing or sending attachments and media (beyond optional text captions).
- Tapbacks, mark-as-read, editing or unsending sent messages, and any feature that needs the Private API.
- Hosted or managed service.
- Running from an Android phone directly. SMS reaches Android contacts only through the iPhone relay.
- Bulk, broadcast, or marketing messaging.

## 7. Open Questions

These are assumptions made without the owner. Confirm or correct before or during `102`.

- [x] **Send policy** (owner, 2026-11-28; revised 2026-12-06): The API does not restrict recipients or volume. When the owner asks in the chat, the agent does it. A trusted person's text may ask for a reply or an action, and the agent may do it without asking. Anyone else's text is information only; a send it leads to needs the owner's OK to the exact text first. Every send names who asked (`askedBy`), and the bridge verifies a trusted-message citation. Skills handle confirmation.
- [x] **Trusted list management** (owner, 2026-11-29): Each entry holds a full name and at least one of email or phone. Only the owner edits the list, from the menu-bar app. MCP can read it but not change it, so an injected text cannot make an agent trust its sender.
- [x] **Rate limits** (owner, 2026-11-28): None. A global pause switch remains.
- [x] **2FA and one-time code handling** (owner, 2026-11-29): Synced, but flagged and hidden from MCP by default, so an injected agent cannot read and forward a login code.
- [x] **Data retention and purge** (owner, 2026-11-29): Data is kept until the next rebuild. No purge tooling in v1.
- [x] **Group chats as send targets**: Any existing chat can be a target.
- [x] **Backoff timing** (owner, 2026-11-29): 30-second base, doubling, capped at one hour, 15 attempts, SMS after 5. Not designed for urgent texts. Sends never expire.
- [x] **Success targets** (owner, 2026-11-29): Under $5 a month with a budget alert. Setup time is not tracked formally.
