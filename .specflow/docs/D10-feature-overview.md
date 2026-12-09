# D10 — Feature Overview

**Product**: iMessage Fire Bridge
**Last updated**: 2026-12-06

---

## Summary

See `.specflow/docs/D01-project-overview.md` for the full product vision and value proposition.

This overview covers the full v1 product: everything needed to go from an empty Firebase project to an owner searching, reading, sending and scheduling texts from any MCP client.

- **Done foundation (spikes, not features)**:
  - 🟢 **F000 — Firebase tech spike**: proved real-time delivery of send requests under owner-only read access, full-text search over the cloud copy, and the Messages-history and sending assumptions on a real Mac.
  - 🟢 **F001 — MCP OAuth spike**: proved the owner-locked OAuth facade, Claude.ai and daemon sign-in, refresh from the Keychain, and the access-token-to-listener exchange in production.
  - The spike code was absorbed into the real packages and then removed (it is in git history). The features below build the real function, the real MCP server and the real menu-bar app. Spike checks still open in D02, D04 and D05 are part of the acceptance of the feature that relies on them (F002, F003, F010, F014).
- **Retired IDs**: F020 (one-time codes) was folded into F005, F009, F010 and F011 so no message is ever stored unflagged; the ID is not reused.
- **Deferred from v1**: a "changed since last check" feed. Thread reads already show current edits, unsends and reactions.
- **Product-wide constraints**:
  - The MCP server speaks the latest protocol revision (2026-07-28) and still serves clients that fall back to 2025-11-25.
  - Every automated test runs on the Firebase emulator suite. Full-text search is the one behavior the emulator can't run, so it sits behind a single seam that the emulator suite replaces with a fake; real search is checked against an Enterprise project.
  - The Mac app is one menu-bar application that is both the background worker and the owner's control surface. Closing its window never stops syncing or sending.

---

## 🟢 C001 — Secure Access

_Lets the owner, and only the owner, connect any AI client and the Mac app to their bridge, and cut any of them off._

### 🟢 F002 — Owner-Locked MCP Connector

An AI client adds the bridge's URL as a connector, signs in as the owner, and can call the bridge's tools. As the first feature, it also sets up the shared workspace and the emulator test suite every later feature builds on.

- An unauthenticated call points the client to the bridge's sign-in metadata, so standard MCP clients, including Claude.ai and Claude Code, connect with no manual setup
- Clients register with a published identity or by registering themselves, then sign in on a consent page that shows the requesting app's name and return address; fetching a published identity refuses private network addresses and oversized documents, and self-registrations are capped so strangers can't run up cost
- Only the owner's Google account can sign in; any other account, checked with a real second account, is refused and no token is issued
- Clients stay connected by refreshing, and a disabled or deleted owner account stops every client within one token lifetime
- The server answers both the latest protocol revision's discovery request and older clients' handshake, with no failed first round trip
- One deploy command publishes the bridge, its rules and its public address, and applies the expiry and cleanup policies that keep cost inside budget; the same flow runs end to end on the emulator suite

**Dependencies**: None

---

### 🟢 F003 — Mac App Sign-In and Live Link

The owner builds the menu-bar app from source; it starts at login, signs in once, and stays linked to the bridge.

- The owner builds and signs the app from source in one step; it starts at login and restarts on its own after a crash
- First launch shows "Signed out"; "Sign In…" opens the browser once for the owner's sign-in (owner decision, 2026-12-09); later launches, and restarts after a crash, need no browser
- The app's credential lives only in the macOS Keychain, never in a file
- Once signed in, the app receives new and changed send requests in real time, under read-only owner access, and stays linked through sign-in refreshes on runs longer than an hour
- The menu shows whether the app is signed in, linked, or needs attention; a revoked or expired sign-in returns the app to "Sign in"
- An app and bridge on incompatible versions refuse to talk and tell the owner to update the app or redeploy the bridge

**Dependencies**: F002

---

### 🟢 F004 — Connected Apps and Revocation

The owner sees which apps have connected and can revoke any one of them.

- The Mac app's Connected Apps panel lists each connected app with its name and when it was last used
- Revoking an app signs it out: every token it holds stops working, without affecting other apps, and it can connect again only if the owner signs it in again on the consent page
- The Mac app itself appears in the list as a connected app
- A revoked app that tries again gets a clear sign-in failure, not partial access

**Dependencies**: F003

---

## 🟢 C002 — Message Mirror

_Keeps a faithful, current copy of the owner's Messages history in their own Firebase, so agents can use it while the Mac sleeps._

### 🟢 F005 — Live Message Sync

New texts on the Mac appear in the cloud copy within seconds, decoded and labelled with people's names.

- Each new message is added once, in order, keyed by each message's unique Messages ID, so re-running sync never duplicates anything
- Message text is decoded from every form Messages stores it in, long messages arrive whole, and messages that look like one-time codes (short-code senders or code patterns) are flagged but still synced
- Each chat carries its participants and their contact names, so agents see names rather than raw numbers
- System events such as group renames and member joins are skipped
- Sync never deletes, and after the Mac sleeps, restarts or goes offline it catches up from where it stopped
- Message bodies and handles never appear in logs

**Dependencies**: F003

---

### 🟢 F006 — Edits, Unsends, Reactions and Receipts

Changes to an existing message update its cloud copy instead of creating new ones.

- An edited message shows its new text and when it was edited
- An unsent message keeps its place but loses its text and is marked unsent
- Reactions appear on the message they target, and removing a reaction removes it
- Delivered and read times update as they happen
- Inline replies link to the message they answer

**Dependencies**: F005

---

### 🟢 F007 — History Load and Rebuild

The owner loads full history on first run and can wipe and reload the cloud copy on demand.

- First run loads the whole existing history, with progress shown in the menu bar
- "Reset Cloud Copy…" in the menu bar, after a confirmation, replaces all messages and chats with a fresh copy from the Mac
- A reset never touches send requests, settings, the trusted list or connected apps
- A reset that fails or is interrupted keeps recommending a reset until one finishes
- A message history that moved backwards, such as after a restore or a new Mac, reloads from the start and prompts the owner to reset
- Simplified 2026-12-06: the rebuild schedule and the resumable rebuild were removed

**Dependencies**: F005

---

### 🟢 F008 — Attachment Captioning

Optionally, the Mac describes attachments in text so agents can find them, without uploading any file.

- Captioning is off by default; the owner turns it on and picks a built-in preset (Claude, Codex or OpenCode) or a custom command, including a local model, from the menu bar
- The caption is added to the message's text in the cloud copy; the file itself never leaves the Mac except to the captioner the owner chose
- A message with attachments waits up to two minutes for its caption, then syncs without one if captioning fails or times out
- Messages after it wait too, so the cloud copy stays in order and "since" reads never skip; this is the one case where a new text takes longer than seconds to appear
- The captioning command is kept only on the Mac, so nothing written to the cloud can make the Mac run a command

**Dependencies**: F005

---

## 🟢 C003 — Search and Read

_Lets any agent find and read the owner's conversations from anywhere, even while the Mac is asleep._

### 🟢 F009 — Chats, People and Threads

An agent lists recent chats, finds the chats a person is in, and reads a whole thread with names.

- Listing chats returns the most recent first, with participants' names and whether each is a group
- An agent can find the chats a given person (phone number or email) is in
- Reading a thread returns its messages in order, with sender names, reactions, edits and unsends
- Every message returned says whose words it is (owner, trusted or untrusted), and every tool result says what each label allows
- Messages flagged as one-time codes are left out of every result
- Reads work from the cloud copy, whether or not the Mac is online

**Dependencies**: F002, F005, F006

---

### 🟢 F010 — Full-Text Search

An agent searches message text and chat names and gets matching messages with context.

- Searching by words finds matching messages, filterable by chat, person and date range
- Searching by name finds chats such as "the soccer group" or "Jane"
- Each result carries the sender's name and its chat, so the agent can open the thread
- Results are capped per call, keeping cost predictable
- Messages flagged as one-time codes never appear in results
- Search is verified against a real Enterprise project, on a pinned version that supports it _(deferred by the owner, 2026-12-03: built and tested against a mock on the emulator; the real-project check is open in D02)_

**Dependencies**: F009

---

### 🟢 F011 — New Messages Since Last Check

An agent fetches every message since its last check, with no gaps and no duplicates.

- Calling with no cursor returns a starting cursor; each call returns the messages after the given cursor, in order, and the next cursor
- Large backlogs come back in pages, and paging through them never skips or repeats a message
- After a cloud copy reset, an old cursor is reported as stale so the agent knows to restart
- Messages flagged as one-time codes are left out, and the cursor still moves past them

**Dependencies**: F007, F009

---

## 🟢 C004 — Sending and Scheduling

_Lets the owner send or schedule a text to anyone from any client, and know exactly what happened to it._

### 🟢 F012 — Send a Text Now

An agent or the owner asks to send a text, and the Mac delivers it and reports real status.

- A send names any phone number, email address or existing chat, including groups, records which connected app created it, and returns at once with a queued status
- A send to an invalid phone number or email, or to a chat that doesn't exist, ends as failed with a reason
- Repeating a request with the same request ID never creates a second send
- The Mac claims each request before sending it, so a request is handled once
- The Mac sends through Messages, marks the request sent only after finding the sent message in the Mac's history, and marks it delivered when Messages reports delivery
- An agent can check any request's status; a request waits as queued while the Mac is offline

**Dependencies**: F003

---

### 🟢 F013 — Retries and SMS Fallback

Failed sends retry with growing delays and switch to SMS for people without iMessage.

- Only hard failures count: a Messages error, no sent message found after a grace window, or an error on the sent message
- Retries wait 30 seconds, doubling up to one hour, for up to 15 attempts by default
- After 5 failed iMessage attempts by default, a phone-number send switches to SMS through the owner's iPhone
- Every attempt is recorded with its service, method and result, and an exhausted request ends as failed with a reason

**Dependencies**: F012

---

### 🟢 F014 — First Text to a New Recipient

A send to someone the owner has never texted still goes out.

- When sending to an existing chat or participant fails for a new handle, the Mac opens a new conversation and sends it there
- This path needs Accessibility permission and an unlocked screen; when either is missing, the attempt fails with a reason the owner can act on
- The attempt record shows which method delivered the message, and the method that works on the current macOS is confirmed on a real Mac

**Dependencies**: F012, F013

---

### 🟢 F015 — Crash-Safe Sending

A send is never lost and never sent twice, even if the Mac app crashes mid-send.

- After a restart, a request that was mid-send is first checked against the Mac's history; if it went out, it is marked sent, not resent
- A request that was claimed but not sent goes back to the queue once its claim runs out
- A request with no matching sent message counts as a failed attempt and is retried only after a grace window, because Messages can record a send late

**Dependencies**: F012

---

### 🟢 F016 — Scheduled Sends

The owner schedules a text for a future time in their own time zone.

- A scheduled send takes a local time, read in the owner's time zone unless the caller names another, and shows that zone back
- The Mac fires it at that time; if the Mac was offline or asleep, it goes out as soon as the Mac returns
- Scheduled sends have no horizon limit and never expire
- The owner's time zone is sent from the Mac each time the Mac app links to the bridge
- When it fires, a scheduled send is handled exactly like a send-now request

**Dependencies**: F012

---

### 🟢 F017 — Review, Edit and Cancel Pending Sends

The owner and agents see pending and scheduled sends and can change or cancel them before they go out.

- Agents can list pending and scheduled sends; the menu bar shows the same list
- A send can be edited (text, recipient or time) only while it is still scheduled or queued
- A send can be cancelled while scheduled, queued or waiting to retry; one already sending cannot be cancelled
- Illegal status changes are refused with a clear reason

**Dependencies**: F013, F016

---

## 🟢 C005 — Agent Guardrails

_Keeps agents acting only for the people the owner trusts, and gives the owner a stop switch and a full record._

### 🟢 F018 — Trusted People

The owner keeps a list of people whose texts may ask an agent for a reply or an action, and agents see who is trusted.

- The owner adds, edits and removes trusted people from the menu bar; each entry has a full name and at least one phone number or email
- Phone numbers and emails are normalized; two numbers with country codes match only on every digit, and a number written without one matches on its last 10 digits
- Agents can read the list but never change it, so an injected text cannot make an agent trust its sender
- Every message returned to an agent says whether its sender is trusted, and changing the list takes effect on the next read
- The list guides agents only; it never limits who the bridge can send to

**Dependencies**: F003, F009, F010, F011

---

### 🟢 F019 — Pause All Sends

The owner stops every send with one switch and resumes when ready.

- The menu bar has a single pause switch, and agents can see whether sending is paused
- While paused, new requests are still accepted and wait; nothing is sent
- The Mac checks the switch before every attempt, so a pause stops sends already in retry
- Resuming releases waiting sends in order

**Dependencies**: F012, F013

---

### 🟢 F021 — Send History

The owner and agents can review every send and who asked for it.

- History lists sends newest first, with status, recipient, time, requesting app and each attempt
- History holds no message text beyond the request itself and never records attempt bodies
- The menu bar shows recent history and highlights failures
- An unexplained send can be traced to the app that created it

**Dependencies**: F013

---

### 🟢 F022 — Bridge Skills Delivered Over MCP

The bridge ships its own agent skills to MCP clients that support skills, so every agent follows the same send and trust policy.

- The server offers skills through the MCP Skills extension: confirm-before-send, trusted-people policy, and action items with the "since" cursor
- Confirm-before-send has the agent show the resolved recipient and exact text and wait for the owner's approval, except where the trusted-people policy allows auto-reply
- The action-item skill reads every message since the agent's last check, and tells the agent to keep the cursor it gets back and pass it on its next run; the bridge stores no cursor for the agent
- Skills update when the bridge is redeployed; there is nothing separate to install
- Clients without skills support still get tool descriptions that state the same rules

**Dependencies**: F011, F012, F018

---

## 🟢 C006 — Mac App and Setup

_Gets a new owner running in one sitting and keeps the Mac side healthy and visible._

### 🟢 F023 — Menu-Bar Status and Alerts

The menu bar shows at a glance whether the bridge is working and flags anything that needs the owner.

- Status shows last sync time, pending and scheduled send counts, and whether sending is paused
- A badge appears for a failed send or a sync error, and clears when resolved; a failed send's badge clears when the owner opens History
- The app keeps running in the menu bar when its window closes
- Simplified 2026-12-06: the popover's Status tab was removed; the menu shows the status

**Dependencies**: F003, F005, F012, F013, F016, F019

---

### 🟢 F024 — Permissions Check

The owner checks the Mac's permissions from the menu bar and is guided to fix any that are missing.

- The check reports Full Disk Access, Automation for Messages and Accessibility, each as granted or missing
- Each missing permission links to the right System Settings page with a one-line reason it is needed
- A permission lost while running raises the menu-bar badge

**Dependencies**: F023

---

### 🟢 F025 — Settings

The owner adjusts how the bridge behaves from the menu bar.

- Settings cover retry limits, the SMS switch point, backoff timing and default phone region
- A keep-awake option, off by default, keeps the Mac awake while sends are pending
- Invalid values are refused with a reason
- Retry limits and the SMS switch point are fixed on each request when it is made, so changing them affects new requests only; backoff timing and the phone region apply from the next attempt or request

**Dependencies**: F003, F013

---

### 🟢 F026 — Setup Guide and Deploy

A new owner follows one guide to create their Firebase project, deploy the bridge and build the Mac app.

- The guide covers creating the project on the Blaze plan, enabling the services it needs, the Enterprise database, search indexes, owner-only sign-in with sign-up disabled, the signing secret, letting the bridge sign in the Mac app, and a $5 budget alert
- The guide walks through the deploy command and the policies it applies
- The guide covers building and signing the Mac app from source, granting permissions, and starting at login
- The guide explains how to regain access if the owner's account is deleted, and how to cut off every client at once
- The guide states plainly that messages are stored unencrypted in the owner's cloud, and that the app must run on one Mac only
- The guide ends with adding the connector URL to an AI client

**Dependencies**: F002, F003, F010

---

### 🟢 F027 — End-to-End Health Check

One check confirms the bridge can send: one test text, followed through the bridge until it is delivered.

- The check runs from the Bridge Panel's Health tab (the menu's "Run Health Check…" opens it) and sends one fixed test text to a handle the owner types
- It shows the text's live status until it is delivered, fails, or runs out of time
- It sends nothing while signed out or while sending is paused, and cancels a text that never went out
- The check never sends to anyone the owner did not name
- Simplified 2026-12-06: the step list (sign-in, link, permissions, cloud copy, search) was removed

**Dependencies**: F010, F012, F024

---

<!--
  Status key:
  🔵 To Do | 🟡 In Progress | 🟢 Done
-->
