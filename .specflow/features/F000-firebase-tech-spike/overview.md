---
feature: firebase-tech-spike
fid: F000
status: implementing
---

# Firebase Tech Spike (F000) — High-Level Design

## 1. Feature Overview

A working minimum version of the bridge's riskiest technology, built before the component designs (`104` onward). It proves that a send request written through the function reaches the Mac in real time and is locked to the owner, that search works, and that the Mac can read and send what the design assumes. Most checks run on the Firebase emulator. A new Firebase project is created first, so the checks the emulator can't cover run against the real Enterprise database.

### In Scope

- Create the project's Firebase setup:
  - A new project on the Blaze plan.
  - A Firestore Enterprise database in Native mode.
  - Google sign-in for the owner.
  - A $5 budget alert.
  - Local emulator configuration.
- A minimal tRPC function that does every write through the Admin SDK and issues the owner a Firebase custom token.
- A minimal Node client that signs in with that custom token and holds a read-only `onSnapshot` listener on the outbox, under Security Rules that only allow the owner to read.
- A Pipeline `search()` check over synthetic messages, run from the function against the real Enterprise database.
- Read-only Mac checks against the real `chat.db`:
  - The change columns: `date_edited`, `date_retracted`, `date_delivered`, `date_read`.
  - Tapback links.
  - The chat GUID prefix.
- Mac send checks to the owner's own handles, through the chat target, the participant target, and the URL-plus-Return fallback for a new recipient. Then a cost measurement and a findings report that settles the D02 open questions.

### Out of Scope

- The full OAuth 2.1 server, DCR/CIMD, and the MCP server or tools. The spike authenticates with a plain Firebase Google sign-in.
- The Electron menu-bar app, the real ingest pipeline, the `attributedBody` decoder, and captioning.
- The send state machine: claim leases, retries, backoff, SMS fallback, and crash recovery.
- Uploading any real message content to Firebase. Search and cost use synthetic data only.
- Production-quality code. Spike code may be reused later but is not held to the component designs.

---

## 2. Acceptance Criteria

- **Realtime outbox:**
  - An outbox item created through tRPC reaches the signed-in listener within 2 seconds, on both the emulator and the real Enterprise database.
  - Status changes made through tRPC reach it the same way.
  - Items created while the client was offline arrive once it reconnects.
- **Rules lock:** The listener keeps working after the custom-token ID token expires and refreshes (more than 1 hour of runtime). On the real Enterprise database:
  - Any direct client write is denied.
  - A read by a non-owner account is denied.
  - The emulator results match.
- **Search:** `search()` on the real Enterprise database finds a seeded message by a word in its body, with a chat filter applied. The working Admin SDK version is recorded so it can be pinned.
- **Mac findings:**
  - Editing, unsending, delivering and reading a test message each change the expected `chat.db` column.
  - A test send to a handle with no existing chat arrives, and the method that worked is recorded.
  - The chat GUID prefix on the current macOS is recorded.
- **Cost and docs:** A bulk insert, a wipe-and-reload, and searches over a synthetic set (at least 100,000 messages) are measured and extrapolated to 10⁶ messages. The findings report states pass or fail against the $5-a-month target, and D02's affected open questions are closed or changed to match.

### Key Constraints

- Test sends go only to handles the owner controls.
- Chat GUID checks only report structure (prefix, chat type). No message bodies, names or handles from `chat.db` leave the Mac or appear in the report.
- The emulator does not support `search()`, and does not prove Enterprise-edition behaviour. Those checks must pass on the real project before they count.
- Setup steps are written down as they are done. They become the first draft of the D01 setup guide.

---

## 3. User Journey

- **Owner creates the Firebase project**
  - Creates the project, links Blaze billing, and adds a Firestore Enterprise database in Native mode.
  - Enables Google sign-in and records the owner UID used by the rules and the function's owner check.
  - Sets a $5 budget alert, and grants the function's service account the Token Creator role.
  - Initializes the repo for Functions, Firestore and the Auth emulator.

- **Owner starts the emulators and signs the spike client in**
  - The tRPC function and owner-only, read-only outbox rules load into the emulators.
  - The client signs in with Google (an emulator user locally), calls the function's token procedure, and receives a custom token.
  - The client calls `signInWithCustomToken` and opens the outbox listener.

- **Owner creates and updates a send request through tRPC**
  - The function writes the outbox item with the Admin SDK. The listener prints it, with its latency.
  - Status updates written through tRPC appear on the listener in order.
  - The client tries a direct write and a non-owner read, and both are denied.

- **Owner repeats the run against the real project and checks search**
  - The function and rules are deployed. The same listener and rules checks run on the Enterprise database, including a run of more than an hour across a token refresh.
  - Synthetic messages are seeded, and `search()` queries return the expected matches.

- **Owner runs the Mac checks**
  - A read-only script reports the change-column behaviour as the owner edits, unsends and reacts to a test message, and reports the chat GUID prefix.
  - Test sends go to the owner's own handles through each send method, including a handle with no existing chat.

- **Owner measures cost and reviews the findings**
  - The synthetic bulk insert, wipe-and-reload, and searches run. Usage is read from billing and extrapolated.
  - A findings report lists pass or fail for each check, with versions. D02's open questions are updated to match.
