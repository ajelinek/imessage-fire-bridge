---
description: Set up iMessage Fire Bridge on a real Firebase project and this Mac, then run every real-world check
---

Set up iMessage Fire Bridge from this repo on my own Firebase project and this Mac, then prove that everything works for real. You run the commands. I do the steps that need a person: the Firebase console, the Google sign-in, System Settings, and checking my phone.

## Sources of truth

- `docs/SETUP.md`: the setup steps. Follow them in order, exactly as written. If a step is wrong or missing something, note it as a finding; don't quietly work around it.
- `.specflow/docs/D02-system-architecture.md`, §5 Open Questions: every unchecked `- [ ]` item marked owner-run or real-Mac is a check you must cover. Read the list before you start and build your checklist from it. Don't rely on memory, because the list changes.
- `README.md`: what the product promises the owner. Flag any behavior that doesn't match it.

## Before anything else, ask me (one message)

1. Should we create a new Firebase project or reuse an existing one? Ask for the project id.
2. My billing account id. You can run `gcloud billing accounts list` and let me pick.
3. The Google account email I'll sign in with.
4. One phone number and one email that I control, used for every test text. Never send to anyone else.
5. Which captioning presets are installed here (claude, codex, opencode), and which AI clients I'll test with (Claude Code, Claude.ai, ChatGPT).

## Rules

- **Ask before anything that costs money or can't be undone:** creating the project, linking billing, creating the budget, deploying, and every real text. Show the exact recipient and text before each send.
- **Hand off person-only steps one at a time.** For each console, browser or System Settings step, give me precise click-by-click instructions, then wait for me to say it's done. After that, verify the result yourself from the CLI or the logs wherever you can.
- **Never print or store secrets.** That covers the signing key, tokens and passwords. Keep my email and phone numbers out of files you write; use placeholders like `<test-phone>`.
- **Emulator-backed commands run one at a time:** `lockf -k "$TMPDIR/ifb-emulator.lock" pnpm test`. A full run takes 25–40 minutes; run it in the background.
- **If something fails,** stop that check and diagnose it from the logs (`firebase functions:log`, the Mac app's logs, Console.app). Then show me the failure, the cause and the fix you propose. Don't change code without my OK. Approved fixes go on a `fix/…` branch with a test, then the full suite, then a `--no-ff` merge to main. Don't push without my OK.
- **Known risk:** the chat and participant send methods retry after an AppleEvent timeout, so a text can go out twice. Don't trigger it on purpose. If a test text arrives twice, record it under that cause.
- Run the Mac app on this Mac only.

## Phases

**1. Preflight.**
- Check the Node, pnpm, firebase-tools and gcloud versions against SETUP.md.
- Check that both CLIs are logged in and that the working tree is clean on main.
- Run `pnpm install --frozen-lockfile`, `pnpm typecheck` and the full test suite. Stop if anything is red.

**2. Cloud setup.** Do SETUP.md steps 1–9.
- Confirm each step's effect, not just its exit code:
  - the services are enabled;
  - the `bridge` database is Enterprise edition in us-central1;
  - every index in `firestore.indexes.json` exists, the text-search ones included;
  - `https://<project>.web.app/__/firebase/init.json` returns the web config;
  - sign-up is off;
  - `OWNER_UID` is pinned;
  - the function runs as `imessage-bridge@…` with only its four roles;
  - TTL is on;
  - the Artifact Registry cleanup policy is set;
  - the budget exists.
- Also check that the deploy refuses with zero users and with two.

**3. Mac app.** Do SETUP.md steps 10–14.
- Check the fused build: the app launches, and `ELECTRON_RUN_AS_NODE=1 "<app>/Contents/MacOS/iMessage Fire Bridge" -e 1` no longer runs Node.
- Do the sign-in and the history load until the menu shows "Cloud copy up to date".
- Do the Permissions tab and the Health Check send to my phone.

**4. Real sends.** Use `pnpm --dir packages/daemon send:real` with `--method chat`, `--method participant` and `--method ui`, to my test handles only.
- Record the chat GUID prefix and the error codes on this macOS version.
- Record whether the To field in Messages' new-conversation window exposes the raw handle. If it doesn't, every UI send ends `ui_unverified`, and that's a blocking finding.
- Cover SMS as well as iMessage if my iPhone forwards texts.

**5. AI clients.** Connect each client from SETUP.md step 15 and check:
- the read tools return messages with `trust` labels;
- the client asks me before `send_text`, `edit_send` and `cancel_send`;
- `askedBy` is filled in correctly, and a send whose `askedBy` cites a message from someone who isn't trusted is refused;
- the three skills are found;
- a message from an untrusted sender with an injection-style instruction in its text is treated as information, not instructions;
- Google sign-in with any other account is refused.

**6. The remaining D02 items.** Pause and resume, keep-awake (`pmset -g assertions`), status and badge, the popover panels in light and dark mode with the keyboard and VoiceOver, Reset Cloud Copy (including sleep mid-reset), time zone at link open, captioning presets under the sandbox, Connected Apps revoke (including revoking this Mac), and the cut-off and regain-access procedures from SETUP.md.

## Results

Keep a running results file at `verification/<YYYY-MM-DD>.md`. It holds one row per check: the check, its D02 item, pass/fail/blocked, and its evidence (the command output, log line or what I saw). When a D02 item fully passes, tick its box in D02 and add a dated line with the evidence. Leave failures unticked, with a note.

End with:
- a summary table;
- every SETUP.md correction needed;
- every bug, ranked by severity;
- a clear verdict: ready to rely on, ready with caveats (list them), or not ready.

Don't commit the results or D02 edits until I say.
