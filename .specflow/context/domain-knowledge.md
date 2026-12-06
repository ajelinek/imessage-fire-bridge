# T00 — Domain Knowledge

## 1. Domain Overview

**Project**: iMessage Fire Bridge

**Domain**: Personal messaging automation. A self-hosted relay connects remote AI agents to one owner's Apple Messages (iMessage plus SMS, MMS, and RCS sent through the iPhone).

**Last updated**: 2026-11-28

**Research date**: 2026-11-28

**Bottom line**: Remote Claude surfaces (claude.ai, the mobile apps, Duet, cloud routines) can reach only *remote* MCP connectors. Every iMessage integration that can read history, including Anthropic's own, runs locally on a Mac. That gap is real for individual users, but it is narrower than "nothing exists". Claude Dispatch (phone to Mac) and DIY HTTP or tunnel setups each cover part of it. The project is credible only if it is (a) reachable as an OAuth-protected remote MCP server, (b) safe by default for outbound sends, because an agent that reads untrusted inbound texts and can also send is a textbook prompt-injection target, and (c) honest that copying messages into Firestore moves them out of Apple's end-to-end-encrypted (E2EE) boundary.

---

## 2. Market Context

- **Current state (fact)**: Apple publishes no API for reading or sending personal iMessages. Every third-party tool does one or both of these:
  - It reads `~/Library/Messages/chat.db` directly. This needs Full Disk Access, and Apple does not document the schema ([jachimo chat.db reference, 2026-03](https://jachimo.github.io/research/imessage-chatdb-reference)).
  - It drives Messages.app, either through AppleScript (which needs Automation permission) or through a "Private API" helper that requires System Integrity Protection (SIP) to be disabled ([OpenClaw iMessage docs](https://docs.openclaw.ai/channels/imessage.md)).
- **Current state (fact)**: The only sanctioned way for a third-party AI to appear inside iMessage is Apple's Messages for Business. Poke became the first AI agent approved there in June 2026, under conditions such as identifying itself as AI ([9to5Mac, 2026-06-04](https://9to5mac.com/2026/06/04/apples-messages-app-on-iphone-now-has-a-third-party-ai-agent/)). That channel lets you *text an agent*. It does not give an agent access to *your* message history.
- **Important trends**:
  - **Agents are moving to the cloud and becoming proactive.** Claude Duet (research preview, announced 2026-10-21, Pro/Max waitlist) watches connected apps, sends a morning brief, and asks before it sends anything ([9to5Google](https://9to5google.com/2026/10/21/claude-duet-anthropic-ai-agent-waitlist), [betanews](https://betanews.com/article/proactive-ai-agent-claude-duet/)). Claude Code routines run on Anthropic's cloud and "cannot see … local MCP servers"; they need HTTP MCP connectors ([routines docs](https://code.claude.com/docs/en/routines)). This is exactly the gap the user describes.
  - **MCP auth has standardized on OAuth 2.1.** Remote MCP servers MUST publish Protected Resource Metadata (RFC 9728). Client ID Metadata Documents (CIMD) are the preferred client registration, and Dynamic Client Registration (DCR) is deprecated ([MCP spec 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization), [WorkOS summary](https://workos.com/blog/mcp-2025-11-25-spec-update)). A 2026-07-28 spec revision exists; I did not review how it differs.
  - **RCS on Apple is still settling.** Forum reports say that the Tahoe 26.5 end-to-end-encrypted RCS change broke Text Message Forwarding to Macs for some users ([Apple Community](https://discussions.apple.com/thread/256300086)). This is anecdotal and Apple has not confirmed it.
  - **Apple acts against automation that looks like spam.** Apple banned Macs that Beeper used for iMessage registration in 2023–24 ([Android Central](https://www.androidcentral.com/apps-software/beeper-drops-imessage-integration-after-apple-bans-linked-macs)). Vendors describe Apple ID or number flags after automated sends ([Lindy engineering](https://lindy.ai/blog/imessage-api-three-rewrites-one-apple-ban-and-what-actually-works)).
- **Relevant substitutes**: see the comparison in §5. The closest are Claude Dispatch, Anthropic's "Read and Send iMessages" desktop extension, Claude iOS's Messages handoff, BlueBubbles, and DIY local MCP servers exposed over HTTP, SSH, or Tailscale.

---

## 3. User Landscape

### Primary: the technical owner-operator (single user)

- **Primary goal**: Let any Claude surface (phone, web, Duet, cloud routines, other MCP clients) search and read their own texts, pull out action items, and send or schedule texts on their behalf, without keeping a Claude Desktop session open.
- **Friction / constraints**:
  - They already have a local-only plugin that works (the orchestrator notes it has read, search, contacts, a two-step send, and a trusted-contacts allowlist). It breaks the moment the agent is not on the Mac.
  - They must bring their own Firebase project on the Blaze plan. Cloud Functions requires Blaze ([Firebase Functions FAQ](https://firebase.google.com/docs/functions/faq-and-troubleshooting)).
  - They must keep a Mac awake, logged in, and signed in to Messages, with an iPhone online for SMS and RCS.
- **Priorities**: Data ownership (their GCP project, their Google account only), low ongoing cost, reliability of sends, and a setup that takes an hour, not a weekend.

### Secondary: the agent (non-human actor)

- **Primary goal**: Call clear, well-described MCP tools (search, read thread, resolve contact, draft, send, schedule, cancel) and get structured results, including delivery status.
- **Friction / constraints**:
  - Agents cannot see the Mac. They need to know whether the daemon is online and whether a send actually went out.
  - Inbound texts are untrusted input to the agent.
- **Priorities**: Deterministic contact and thread resolution, idempotent sends, and clear failure states.

### Affected but not consenting: the owner's correspondents

- **Primary goal**: None. They texted a person, not a cloud database.
- **Friction / constraints**: Their messages, phone numbers, and sometimes 2FA codes or health and financial details get copied into a cloud store and read by an LLM.
- **Priorities**: Implicit expectation of iMessage-level privacy. This is a trust and ethics stakeholder that the design must respect even though they never use the product.

---

## 4. Domain Workflows & Decision Points

1. **Ingest (daemon, continuous)**: A new row appears in `chat.db`. The daemon notices (WAL file change or polling), reads the `message` row, decodes `attributedBody` when `text` is NULL (common since Ventura), resolves `handle` and `chat`, and writes it to Firestore. It succeeds when Firestore converges to the Mac's state with no duplicates. Domain realities:
   - Tapbacks are separate rows with `associated_message_type` codes 2000–2005 (negative codes for removals).
   - Replies use `thread_originator_guid` and `reply_to_guid`.
   - Edits and unsends set `date_edited` and `date_retracted`.
   - Timestamps are nanoseconds since 2001-01-01.
   - `service` is iMessage, SMS, MMS, or RCS.

   Source for all of the above: [jachimo](https://jachimo.github.io/research/imessage-chatdb-reference). Community decoders disagree on the blob format, and at least one Claude plugin truncated messages over 127 bytes on macOS 15 ([claudeissues #41520](https://claudeissues.com/issue/41520-imessage-plugin-parseattributedbody-truncates-messages-127-bytes-on-macos-15)).
2. **Backfill (one-time, owner-initiated)**: Importing years of history. This drives write cost, search index size, and privacy exposure. It is an explicit decision, not a default.
3. **Search and read (remote agent)**: The agent calls a search tool. The function runs a Firestore Enterprise pipeline with a `search(...)` stage using `documentMatches`. Default sort is newest-first, and sorting by relevance costs extra ([Firestore text search](https://docs.cloud.google.com/firestore/native/docs/text-search)). The agent then reads the thread around a hit.
4. **Send now (remote agent → daemon)**: The agent creates an outbox record. The daemon (listening through Core-operation realtime listeners) claims it, applies the send policy, sends via AppleScript, then confirms delivery by spotting the matching `is_from_me` row in `chat.db` and writes status back.
5. **Schedule (remote agent → daemon)**: Same as send-now, with a `sendAt` time and timezone. The daemon fires when the time arrives. If the Mac was asleep, it must decide whether to send late or expire.
6. **Optional attachment captioning (daemon)**: For a message with an image, the daemon pipes the file to a local CLI model (Claude Code, OpenCode, and so on) and stores a text description. Attachments themselves stay local.

**Decision points that matter**:

- **Send authorization**: For each outbound message: auto-send, require owner confirmation, or block? Decided by recipient allowlist, whether the agent initiated it in reply to inbound content, rate limits, and content checks.
- **Late scheduled send**: Was the Mac offline at `sendAt`? Send late, send only within a grace window, or fail and notify?
- **Service choice**: iMessage vs SMS/RCS for a recipient. Is the iPhone available for relay?
- **Ambiguous contact or chat resolution**: Several handles for one person, or a group chat vs a 1:1 chat. The wrong-recipient risk is real. A Keyboard Maestro forum thread reports Messages sending to the wrong recipient ([KM forum](https://forum.keyboardmaestro.com/t/send-imessage-action-2023-reliability-and-alternate-methods/32267)).
- **What leaves the Mac**: All messages, an allowlist of chats, or redacted content (for example, stripping 2FA codes)? And how long it stays in the cloud.

---

## 5. Market Expectations & Differentiation

### Competitors and substitutes

| Option | Read history remotely | Send remotely | Schedule | SMS/RCS | Self-owned data | Works from Claude mobile, Duet, or cloud | Key caveat |
|---|---|---|---|---|---|---|---|
| Anthropic "Read and Send iMessages" extension ([listing](https://claude.com/connectors/read-and-send-imessages)) | Desktop only | Desktop only | No | Not stated | Local | No (desktop extension) | Local MCP is unavailable to claude.ai, Cowork cloud, and mobile ([Claude FAQ](https://claude.com/docs/connectors/faq)) |
| Claude Dispatch ([support](https://support.claude.com/en/articles/13947068-assign-tasks-from-anywhere-in-claude-cowork)) | Yes, via desktop connectors | Yes | Cowork recurring tasks | Via Messages.app | Local | Phone only, needs Desktop app open and Mac awake | Limited beta, "isn't available to new users"; not usable by Duet or routines |
| Claude iOS Messages handoff ([support](https://support.claude.com/en/articles/11869619-use-claude-with-ios-apps)) | No | Draft, then user taps send | No | Yes (native) | n/a | Mobile only | No history access and no autonomy |
| BlueBubbles server + clients ([FAQ](https://bluebubbles.app/faq/)) | Yes (own clients, REST API) | Yes | Yes | Partial | Self-hosted Mac | Not natively; third-party BlueBubbles MCP exists ([lobehub](https://lobehub.com/ja/mcp/h5kk-bluebubbles-mcp)) | Rich features (tapbacks, edits, unsend) need the Private API, which needs SIP off; built as a chat client, not an agent backend |
| OpenClaw `imsg` / BlueBubbles channel ([docs](https://docs.openclaw.ai/channels/imessage.md)) | Into the OpenClaw agent | Yes | Via agent | Basic | Self-hosted | Only inside OpenClaw | `imsg` labeled legacy; pairing codes for unknown senders |
| Community MCP servers (e.g., [mac_messages_mcp](https://github.com/carterlasalle/mac_messages_mcp), [anipotts/imessage-mcp](https://mcpservers.org/de/servers/anipotts/imessage-mcp) with HTTP transport) | Local, or DIY HTTP/SSH/Tailscale | Yes | No | Some | Local | Only if you expose and secure it yourself | No OAuth or remote hardening by default; quality varies |
| Beeper ([2026 guide, secondary](https://www.itechguides.com/?p=883522)) | In Beeper Desktop on Mac | Yes | Unknown | n/a | Beeper's app | No agent surface | iMessage is Mac-only after the 2023–24 Apple crackdown. Texts.com was folded into Beeper (from background knowledge, unverified here) |
| AirMessage ([GitHub](https://www.github.com/airmessage/airmessage-server/issues/43)) | Own clients | Yes | No | Limited | Self-hosted Mac | No | Maintenance status unclear |
| Poke ([TechCrunch](https://techcrunch.com/2026/04/08/poke-makes-ai-agents-as-easy-as-sending-a-text/)) | No (you text Poke) | Poke texts you | Reminders | Yes | Vendor-hosted | n/a | Different paradigm; cannot act as you |
| Apple "Send Later" ([Apple](https://support.apple.com/guide/messages/icht113734b8)) | n/a | Manual | Up to 14 days, server-side | iMessage only | Apple | No | Cannot be agent-driven; no SMS or RCS |
| imessage-exporter ([README](https://raw.githubusercontent.com/ReagentX/imessage-exporter/develop/README.md)) | Export files | No | No | Reads all | Local | No | The best reference decoder (Rust `imessage_database` crate) |

The claim "nothing secure, self-owned, remote-agent-accessible", tested:

- **Partly true.** No product found combines all five of: OAuth remote MCP, cloud full-text search over history, agent-driven send and schedule (including SMS), single-owner lock, and bring-your-own cloud.
- **Partly overstated.** Dispatch already lets the phone use local iMessage tools, but it is gated beta, needs an open Desktop session, and is not reachable from Duet or routines. A competent user can also expose a local MCP server over Tailscale or Cloudflare. That path has no turnkey auth and no offline search. MCP tunnels solve this properly but are Enterprise-only research preview ([MCP tunnels](https://claude.com/docs/connectors/mcp-tunnels/overview)).

### What users already expect

- **Two-step send with preview.** The user's local plugin does this, Claude iOS hands off for the user to tap send, and Duet "asks before it sends". Silent autonomous sending would be a step backward in trust.
- **Accurate text.** `attributedBody` decoding with no truncation, correct handling of tapbacks, edits, and unsends, and contact names rather than raw phone numbers.
- **Group chats and SMS work.** Users judge on green-bubble and group reliability, which is exactly where AppleScript is weakest ([MacScripter](https://www.macscripter.net/t/sequoia-messages-send-file/76468), [Apple forum -1728](https://developer.apple.com/forums/thread/8634)).
- **Standard connector auth.** Adding the URL in Claude's "Add custom connector" dialog and signing in should just work. That means OAuth with CIMD or DCR. Request-header auth is "in beta and available to a limited set of organizations" ([Claude docs](https://claude.com/docs/connectors/custom/remote-mcp)).

### Where this project can differentiate

- **The only path for cloud agents.** Duet, routines, the mobile apps, and other hosted MCP clients get message search and send without a desktop session. The Mac only has to be online for *sending*; reading and search work while it sleeps. Dispatch cannot do this.
- **Agent-driven scheduling across iMessage and SMS/RCS, beyond 14 days.** Apple's Send Later is iMessage-only and capped at 14 days.
- **Bring-your-own-cloud ownership.** Data lives in the owner's GCP project, sign-in is locked to one Google account, and the whole stack is auditable open source. This contrasts with vendor relays (Beeper, Poke, Lindy-style services).
- **Policy-enforced sending.** The allowlist, rate limits, confirmation, audit log, and kill switch are enforced by the daemon and the function, not by the model. This matters because routines run connector write tools "without asking for permission" ([routines docs](https://code.claude.com/docs/en/routines)).
- **Local-model attachment captions.** Images are understood without uploading the image itself.

### Risks to the current thesis

- **Platform risk from Anthropic.** If Dispatch reaches GA, or Anthropic ships a remote or cloud-synced iMessage connector, or opens MCP tunnels to individuals, the wedge shrinks. The download page already hints at iMessage on mobile ([claude.com/download](https://website.claude.com/download)); it was not verified what that covers beyond handoff.
- **Platform risk from Apple.** AppleScript sending for Messages has regressed repeatedly (Sequoia attachment and participant breakage), and automated volume can get the owner's Apple ID flagged.
- **Setup burden.** Blaze billing, Firestore Enterprise, Identity Platform (if blocking functions are used), Full Disk Access, Automation permission, and an OAuth facade. Open-source adoption may stall here.
- **Firestore Enterprise text search is Preview.** It is listed as "Yes (Preview)" ([editions overview](https://docs.cloud.google.com/firestore/docs/editions-overview)). Pipelines are preview, have no emulator support, and have no realtime listeners ([InfoQ, 2026-02](https://www.infoq.com/news/2026/02/firestore-enterprise-pipeline)). Behavior and pricing may change.
- **Privacy backlash.** Uploading third parties' E2EE messages to a cloud database is a defensible personal choice, but it needs to be loud in the docs.

---

## 6. Regulatory / Operational Constraints

- **Regulatory**:
  - **TCPA (US).** *Facebook v. Duguid* (2021) narrowed "autodialer" to random or sequential number generators ([Wiley](https://www.wiley.law/alert-SCOTUS-Provides-TCPA-Clarity-by-Rejecting-Expansive-Autodialer-Definition)). Personal one-to-one texts to known contacts are low-risk. *Interpretation*: commercial or bulk use (marketing blasts, outreach to non-contacts) could still raise consent and anti-spam exposure under TCPA, CTIA carrier rules, and state laws. I did not research these in depth. The project should state that it is for personal correspondence and refuse broadcast patterns.
  - **Privacy of correspondents.** Messages contain third parties' personal data, 2FA codes, and sometimes health or financial data. Personal or household use is usually exempt from GDPR and CCPA. *Inference, not legal advice*: anyone who deploys this for a business may lose that exemption.
  - **Apple terms.** Apple Account and Media Services terms are not researched here. Practical enforcement is Apple disabling iMessage or the Apple ID for spam-like behavior (vendor reports, not Apple policy).
- **Operational**:
  - **Mac requirements.** Messages.app signed in. The daemon runs as a per-user LaunchAgent, because GUI scripting of Messages needs a logged-in session. Full Disk Access is needed for `chat.db` ([jachimo](https://jachimo.github.io/research/imessage-chatdb-reference)) and Automation permission for Messages (Apple events error -1743 when it is missing, per [OpenClaw](https://docs.openclaw.ai/uk/channels/imessage)). The Mac must be awake.
  - **SMS, MMS, and RCS.** The "Android texts" in the brief are not sent from Android. They are carrier texts relayed through the owner's **iPhone**, which must be "turned on and connected to Wi-Fi or cellular", with Text Message Forwarding or Messages in iCloud enabled ([Apple HT208386](https://support.apple.com/HT208386), [Apple guide](https://support.apple.com/en-gb/guide/messages/aside/icht8a28bb9a)). Availability varies by carrier and region.
  - **Firebase.** Blaze is required for Functions; the free tier is 2M invocations per month ([FAQ](https://firebase.google.com/docs/functions/faq-and-troubleshooting)). Enterprise billing is per read unit (4 KiB) and write unit (1 KiB), from $0.05 per million read units and $0.26 per million write units in us-central1, and full-text search adds read units by query complexity ([Enterprise pricing](https://firebase.google.com/docs/firestore/enterprise/pricing)). Auth blocking functions (`beforeUserCreated` and `beforeUserSignedIn`) require upgrading to Identity Platform and must respond within 7 seconds ([blocking functions](https://firebase.google.com/docs/auth/extend-with-blocking-functions)).
  - **Daemon credentials.** Google treats a service-account key like a password, with no extra sign-in checks, and advises using alternatives where possible ([GCP IAM key guidance](https://docs.cloud.google.com/iam/docs/best-practices-for-managing-service-account-keys)). Admin SDK access also bypasses Security Rules. *Recommendation*: the daemon signs in as the owner (or as a dedicated device identity) with a refresh token in the macOS Keychain, constrained by Security Rules. Do not drop an admin key on the laptop.
  - **Claude connector egress.** Claude reaches custom connectors from Anthropic's cloud, not from the device ([Claude FAQ](https://claude.com/docs/connectors/faq)). The function must be publicly reachable over HTTPS. The OAuth callback is `https://claude.ai/api/mcp/auth_callback`.
- **Geographic or market-specific**: RCS and SMS forwarding depend on carrier and region. Firestore Enterprise text search is unsupported under Assured Workloads data-residency controls ([text search docs](https://docs.cloud.google.com/firestore/native/docs/text-search)).

---

## 7. Domain Vocabulary & Concepts

- **Owner**: The single human whose Apple Account, Mac, and Firebase project this is. There is one owner per deployment.
- **Daemon (Mac agent)**: The LaunchAgent on the owner's Mac. It ingests from `chat.db` and executes outbox sends. It is the only component that touches Apple software.
- **Bridge function / MCP endpoint**: The single Cloud Function that serves remote agents. It should speak MCP over Streamable HTTP and enforce OAuth.
- **chat.db**: The Messages SQLite store (`message`, `handle`, `chat`, `attachment`, plus join tables). Its schema is undocumented and changes across macOS releases.
- **attributedBody**: A binary serialized attributed-string blob. On Ventura and later it is often the only copy of the text.
- **Handle vs contact vs chat**: A handle is one phone number or email address. A contact is a Contacts card that may map to several handles. A chat is a 1:1 or group conversation (its GUID is the addressable target). Later documents must not conflate these.
- **Service**: iMessage, SMS, MMS, or RCS. It decides whether the iPhone relay is needed.
- **Tapback / reaction, threaded reply, edit, unsend**: Message events stored as separate rows or columns. They are not plain text messages.
- **Outbox item (send request)**: An agent's request to send. States: `pending_approval → queued → claimed → sent → delivered/confirmed`, or `failed`, `cancelled`, `expired`.
- **Scheduled send**: An outbox item with `sendAt` and an IANA timezone, executed by the daemon (Apple Send Later is a different feature).
- **Send policy**: Server-enforced rules covering the recipient allowlist, rate limits, confirmation requirement, quiet hours, and the kill switch.
- **Heartbeat**: The daemon's liveness signal, which agents can read before promising a send.
- **Text Message Forwarding / Messages in iCloud**: Apple features that let the Mac send and receive the iPhone's SMS, MMS, and RCS.
- **Lethal trifecta**: Private data, plus untrusted content, plus an exfiltration channel. When all three are present together, prompt injection becomes dangerous ([Willison](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/)). This product has all three by construction: message history, inbound texts, and send.

---

## 8. Implications For This Project

- **Implications for `101-project-overview`**:
  - Frame the value as "make your Messages available to *cloud and mobile* agents, under your ownership". Do not frame it as "iMessage API". Name Dispatch and local extensions as alternatives and say when to use them instead.
  - Scope "Android" correctly: SMS, MMS, and RCS via iPhone relay, with the iPhone required to be on.
  - State the privacy trade-off plainly: messages leave Apple's E2EE boundary and are protected only by Google Cloud encryption at rest and the owner's account security.
- **Implications for architecture and data**:
  - **The function is a remote MCP server (recommendation, high confidence).** It needs Streamable HTTP, Protected Resource Metadata, and an OAuth 2.1 authorization-server facade that supports CIMD (preferred) and DCR (fallback). Its login step should be Firebase Auth or Google sign-in locked to the owner's email. Firebase Auth is not itself an MCP-compliant OAuth authorization server, so this facade is real work and the biggest design item. There is a community pattern ([ITNEXT walkthrough](https://itnext.io/securing-your-mcp-server-with-firebase-auth-a-production-walkthrough-651bf398d797)), unverified.
  - **Single-user lock in depth.** Enforce it at three layers: the OAuth facade (email and uid allowlist), Firestore Security Rules (`request.auth.uid == ownerUid`), and optionally an Identity Platform blocking function. The blocking function adds upgrade friction, so treat it as optional.
  - **Firestore usage split.** Use Core operations for the daemon's realtime outbox listener and pipelines only for search. Design around pipelines having no emulator and being Preview, which means search tests need a real project or an abstraction layer.
  - **Keep the data model faithful to chat.db.** Separate message, chat, handle, contact, and event (tapback, edit, unsend) entities, with a stable GUID-based idempotency key so re-ingest and backfill are safe.
  - **Scheduling.** The daemon owns time-based firing; Cloud Scheduler is not needed for v1. Add a server-side "expired" sweep so late sends are an explicit policy, not an accident.
  - **Daemon credentials.** No service-account key on disk. Use a Keychain-stored owner or device credential under Security Rules.
- **Implications for UX and UI**:
  - The primary "UI" is the MCP tool surface plus a setup CLI. Write tool descriptions for agents: resolve contact, then confirm, then send.
  - The owner needs an approval channel that works from the phone. Options: confirm in the Claude chat (the two-step preview pattern), a minimal hosted approval page, or a push notification. This is open.
  - Show the daemon status ("Mac offline since 14:02; scheduled sends will be late") everywhere a send is promised.
- **Implications for feature planning (missing capabilities in the current concept)**:
  - **Must-have for a credible v1:**
    - The remote MCP tool surface and OAuth (above).
    - **Send safety.** Recipient allowlist (reuse the trusted-contacts concept), per-recipient and global rate limits, confirm-before-send by default, an append-only audit log, a kill switch, and a hard block on agent sends to numbers never seen in history.
    - **Delivery feedback loop.** The daemon confirms via `chat.db` and reports `sent`, `failed`, or `not delivered` back to the outbox.
    - **Daemon heartbeat and offline behavior.** Queue while the Mac is offline, with an expiry policy for stale sends.
    - **Idempotency and dedupe.** Client-supplied request IDs, plus exactly-once claiming by the daemon.
    - **Contact name resolution sync.** Push a minimal handle-to-name map, because agents cannot use raw numbers.
    - **Chat and thread model.** Support group chats as targets, and reply-in-thread where AppleScript allows.
    - **Scheduling management.** Timezone-aware `sendAt`, cancel, and edit-before-send.
    - **Correct decoding.** `attributedBody`, tapbacks, edits, unsends, and attachment placeholders.
  - **Should-have:**
    - Backfill with a date or chat filter.
    - Retention and TTL, plus a "purge from cloud" command.
    - Chat-level include/exclude filters that control what syncs.
    - **2FA and OTP redaction before upload.** This is high value and low cost.
    - Cost guardrails: budget alerts, and a search-result cap per query.
    - A one-command installer: `firebase deploy`, a LaunchAgent plist, and permission prompts with a doctor or health check (mirroring the existing `imessage_doctor`).
    - **Proactive triggers.** New-message events that a Duet or routine can poll, such as `get_unread_since(cursor)`. There is no documented push-to-agent path today; routines support API-call triggers ([routines](https://code.claude.com/docs/en/routines)), which is worth exploring.
  - **Could-have or deliberately deferred:**
    - Outbound attachments.
    - Tapback, mark-read, edit, and unsend actions. These need the Private API or SIP-off; recommend never requiring SIP-off.
    - Multi-Mac failover with leader election.
    - **Client-side encryption of bodies.** It conflicts directly with server-side full-text search. The options are plaintext search, encrypted bodies with a local index (which loses remote search), or hybrid encryption of chats marked sensitive.
    - Prompt-injection hardening at the data layer: tag inbound content as untrusted in tool results, and never let a send's recipient be derived solely from inbound message content without confirmation.
  - **Do not copy blindly:** BlueBubbles' Private API approach (SIP-off is a non-starter for a security-positioned project), and vendor relays that hold the owner's credentials.

---

## 9. Sources & Confidence Notes

- [Add a connector that isn't in the directory](https://claude.com/docs/connectors/custom/remote-mcp) — Claude docs, current. OAuth options (CIMD, DCR, own client), request headers in limited beta, plan availability.
- [Connectors FAQ](https://claude.com/docs/connectors/faq) and [support 11175166](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) — Anthropic. Mobile uses connectors added on web or desktop; connections originate from Anthropic's cloud; local MCP is desktop-only.
- [MCP tunnels](https://claude.com/docs/connectors/mcp-tunnels/overview) — Claude docs. Enterprise-only research preview.
- [Dispatch support article](https://support.claude.com/en/articles/13947068-assign-tasks-from-anywhere-in-claude-cowork) — Anthropic, "updated over 2 weeks ago". Limited beta; Mac must be awake.
- [Routines](https://code.claude.com/docs/en/routines) — Claude Code docs. Cloud runs cannot use local MCP; write tools run without approval.
- Claude Duet coverage ([9to5Google](https://9to5google.com/2026/10/21/claude-duet-anthropic-ai-agent-waitlist), [betanews](https://betanews.com/article/proactive-ai-agent-claude-duet/)) — secondary, October 2026. Did not find Anthropic's primary page.
- [MCP authorization spec 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) — normative auth requirements.
- [Firestore Enterprise pricing](https://firebase.google.com/docs/firestore/enterprise/pricing), [text search](https://docs.cloud.google.com/firestore/native/docs/text-search), [editions overview](https://docs.cloud.google.com/firestore/docs/editions-overview), [InfoQ 2026-02](https://www.infoq.com/news/2026/02/firestore-enterprise-pipeline).
- [Auth blocking functions](https://firebase.google.com/docs/auth/extend-with-blocking-functions), [Functions FAQ](https://firebase.google.com/docs/functions/faq-and-troubleshooting), [GCP SA key guidance](https://docs.cloud.google.com/iam/docs/best-practices-for-managing-service-account-keys).
- [chat.db reference](https://jachimo.github.io/research/imessage-chatdb-reference) — community reverse-engineering, 2026-03, covers Tahoe.
- Apple: [Text Message Forwarding](https://support.apple.com/HT208386), [SMS/RCS on Mac](https://support.apple.com/en-gb/guide/messages/aside/icht8a28bb9a), [Send Later](https://support.apple.com/guide/messages/icht113734b8).
- [The lethal trifecta](https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/) — Simon Willison, 2025.

**Confidence notes (weak evidence)**:

- **AppleScript send reliability on Sonoma, Sequoia, and Tahoe** (new chats, group chats, SMS service selection, attachments): mostly forum anecdotes. It needs a hands-on spike on the owner's macOS version.
- **RCS forwarding behavior after Tahoe 26.5:** anecdotal only.
- **Firestore Enterprise text search:** Preview. I found no list of supported languages or tokenization, or concrete per-query cost figures.
- **Apple enforcement thresholds** for automated personal sends: vendor anecdotes only.
- **Beeper, AirMessage, and Texts.com current status:** secondary or dated sources.
- **Whether Duet can use custom (non-directory) connectors:** no public source confirmed it. The owner says they do. Every client is treated as a generic MCP client.

**Owner decisions (2026-11-28)**:

- **Send policy.** The MCP API stays thin: no recipient allowlist and no rate limit. `trustedUsers` is an AI guard (who the AI may auto-respond to and act for), read by agent skills, not a send gate. Skills handle approve-before-send. (Revised 2026-11-28.) Revised 2026-12-06: a trusted person's text may ask for a reply or an action and the agent may do it without asking; anyone else's text is information only; every send names who asked (`askedBy`), and the bridge checks a trusted-message citation against the list. The list still never limits recipients.
- **Sync scope.** Full history is synced every time, with no chat filters. Sync must be simple and idempotent, keyed on the message GUID.
- **Encryption.** Not supported. Users who need E2EE should not use the product. Message bodies stay plaintext in Firestore so they can be searched. Transport is TLS.
- **Late scheduled sends.** They go out late once the Mac is back online. Nothing expires.
- **Support floor.** Whatever macOS version supports Messages and a readable `chat.db`. There is no separate floor.
- **Send retries.** Up to 15 attempts by default, and the count is configurable. Retries use exponential backoff, waiting longer before each attempt. Base delay and cap are to be set in the design. Each attempt is recorded on the outbox record. After the last attempt fails, the record is marked `failed`.
- **SMS fallback.** This is configurable. By default, iMessage is tried 5 times, then the remaining attempts go out as SMS through Text Message Forwarding. Each attempt records which service it used. Fallback only applies to phone-number recipients and only when Text Message Forwarding is on. Email-address handles and group iMessage chats cannot fall back, so they stay on iMessage for every attempt.
- **Daemon identity.** The daemon signs in as the owner. Setup runs a one-time Google OAuth browser sign-in, and the refresh token is kept in the macOS Keychain. Security Rules apply to the daemon exactly as they do to the owner. No service-account key and no separate device identity. The whole system is single-user only.
- **Clients.** A generic, spec-compliant remote MCP server that any AI tool can use. Not Claude-specific.

**Text Message Forwarding facts (for SMS, MMS and RCS)**:

- **Proximity.** The iPhone and Mac must share an Apple Account, both use iMessage, and the Mac must be enabled once with a code ([Apple HT208386](https://support.apple.com/HT208386), [Apple Messages guide](https://support.apple.com/en-gb/guide/messages/aside/icht8a28bb9a)). Apple states no proximity or same-network requirement. Older reports say forwarding works across different Wi-Fi networks ([MacRumors 2014](https://www.macrumors.com/2014/11/06/text-messages-phone-calls-on-your-mac)). The iPhone must be on and online. Needs a hands-on test.
- **Retry.** Messages.app does not auto-retry failed sends. A failure shows "Not Delivered" with a red (!) and needs a manual "Try Again" ([OSXDaily](https://osxdaily.com/2017/05/16/resend-messages-mac-not-delivered/)). AppleScript `send` returns no delivery status. The daemon must detect failure from `chat.db` (`error`, `is_delivered`, `is_sent`), then retry with backoff and report status itself.

**Open questions**:

- None blocking. Remaining details (backoff base and cap, OAuth facade design) belong to architecture (`102`).

