# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting) and Vitest, never the
# production project, with the same fixtures and stand-ins as F005's and F006's specs.feature: the emulator build of
# the app, F003's link ("the app is linked as the owner"), the fixture chat.db and fixture Contacts the test builds with
# node:sqlite in temporary folders the app is pointed at (its message table declared with AUTOINCREMENT, so it has a
# "message" row in sqlite_sequence, as Messages' table does), the cloud copy read as an administrator, "a test reader
# watching the cloud copy", "restarting the app", "the Mac sleeps / wakes", the app's log, the bridge's log, sentinels,
# the test stand-in in front of the Hosting emulator for the app's sync calls (/trpc), and F004's confirmation alert
# stand-in, which here also records the alert's type. Full-text search stays behind its fake. No scenario opens the
# real chat.db or Contacts, sends a message, or runs a load, rebuild or delete against a real Firebase project.
#
# Fixtures and stand-ins added by F007:
#   - "The fixture history" is written into the fixture chat.db before the app is first linked: 1,200 rows across a
#     one-to-one iMessage chat with "+15551234567", an SMS chat with "+15557654321" and the iMessage group "Hiking Crew"
#     with "+15551234567" and "bob@example.com". They are 1,100 texts (some stored only in the attributed body, some
#     inline replies), 40 system rows (group renames and member joins), 50 tapbacks and 10 take-backs on earlier texts,
#     written as F005 and F006 write them; 20 of the texts were later edited, 5 unsent, and 300 have delivered or read
#     times. Every row has a chat link.
#   - "The cloud copy matches the Mac's Messages database" means messages and chats hold exactly what F005 and F006
#     would store for the rows the fixture chat.db holds now, each read in its current state: every real message stored
#     exactly once under its Messages ID with its current text, editedAt, retractedAt, replyToGuid, reactions,
#     deliveredAt and readAt; no system row, tapback or take-back is a message; every chat stored once with its current
#     display name and participants, and lastMessageAt its newest stored message's sent time. Nothing else is in either
#     collection.
#   - "The app's history load has finished" means the app linked with the fixture history in chat.db, and its first-run
#     load ran to the end, so the menu shows "Cloud copy up to date".
#   - "The cloud copy's stray documents" are written by the test as an administrator after the history load finished:
#     a forged message that is in no chat.db row; a message whose row the test then deletes from chat.db; the group
#     "Hiking Crew"'s chat document with its displayName changed to "Stale Name"; and a stored text with a love tapback
#     whose reactions the administrator emptied.
#   - "The bridge's other records" are written by the test as an administrator before the scenario's action: one open
#     send request in outbox, system/settings, system/trustedUsers with two trusted handles, and in oauthClients and
#     oauthCodes a registration and a sign-in code of a test app that makes no call during the scenario (so its last-use
#     times never move). "Unchanged, field for field" compares each with the copy the test read just after writing it.
#     "An outbox listener" is an administrator listener on outbox opened before the action and closed at the end.
#   - "The app's sync calls" now include its wipe calls (sync.wipe) as well as its push calls (sync.pushMessages), both
#     recorded by the test stand-in: when, the procedure, its body and size, the ROWIDs a push call carried, and the
#     answer's body. "The bridge's answer to the app's <n>th wipe call is held" makes the stand-in keep that answer
#     until the step releases it.
#   - "The app is stopped after its <n>th confirmed <kind> call" stops the app's main process as soon as the app has
#     saved what that call confirmed, before it makes its next call. <n> counts the calls of that kind made since the
#     scenario's preceding action (so after "chose Rebuild", the rebuild's own calls), not the calls of any earlier step.
#   - "The app's watermark file" is F005's per-bridge file (message-sync.json). "A watermark file from F006" holds this
#     bridge's address, a rowid and a change cursor only, with no load kind and no last-finished time, as F006 leaves it.
#     "No watermark file" removes it, as on a fresh install of the app. Either is set while the app's main process is
#     stopped.
#   - "The Mac's clock moves forward <duration>" moves the time the app reads as now; the rebuild schedule's check
#     timer is shortened for the test. "While the Mac sleeps" moves it between "the Mac sleeps" and "the Mac wakes".
#   - "The owner opens the menu" builds the menu the tray would show and reads it (menu-support.ts). "The cloud-copy
#     lines the menu showed" are recorded by the test each time the app's core publishes a new menu, in order. A
#     submenu radio item "selected" is the checked one. "The outline envelope", "the solid envelope" and "the
#     attention envelope" are F003's icon variants.
#   - "Within <n> seconds" is timed from the step's action. Numbers in the menu are formatted for en-US (for example
#     "1,104 removed").
#
# Round 2 fixtures and stand-ins (TS009-TS019):
#   - "A small history of <n> texts" is written into the fixture chat.db before the app is first linked: n texts from
#     and to "+15551234567" in a one-to-one iMessage chat, every row with its chat link unless the step says otherwise.
#     "Its history load has finished" is "the app's history load has finished" for it. Round 2 uses it in place of the
#     1,200-row fixture history, since none of its scenarios needs that history's system rows, tapbacks or edits.
#   - "A forged message" is written by the test as an administrator after the history load finished: a message in the
#     chat with "+15551234567" that is in no chat.db row. "Gone" means the cloud copy holds no document for it.
#   - "The sentinel history" is TS008's: 250 texts in a group chat whose name, chat GUID, members' handles and Contacts
#     names, texts and Messages IDs are sentinels. "Contains no part of a sentinel" is F005's: no run of 8 or more of
#     its characters.
#   - "A two-byte ID of <n> characters" is a Messages ID of n characters that are each two bytes in UTF-8 and one
#     UTF-16 unit (accented Latin letters), chosen at random by the test, so it is itself a sentinel: 750 characters are
#     1,500 bytes, 751 are 1,502 bytes.
#   - "<n> group renames" are system rows renaming the iMessage group "Hiking Crew" (with "+15551234567" and
#     "bob@example.com", as in the fixture history), which the app sends nothing for (F005).
#   - "The newest <n> texts are deleted from the Mac's Messages database" deletes those rows and their chat links and
#     leaves the message sequence value in sqlite_sequence as it was, as Messages does.
#   - Failing and missing answers are F005's and F006's test stand-in steps and apply only to the app's sync calls (its
#     push and wipe calls): "the bridge answers the app's sync calls with a server error" and "the bridge holds the app's
#     sync calls" (accepts them and neither answers nor forwards them), each "from the rebuild's <n>th <kind> call on"
#     when the step says so, end with "the bridge answers the app's sync calls again". "The bridge's answer to the app's
#     <n>th <kind> call is held" (push or wipe) forwards that call, lets the bridge commit it, and keeps its answer until
#     the step releases it, or past the sync call timeout when the step says so. "The sync call timeout" is F005's 60
#     seconds, shortened to 5 seconds for TS012 and TS018. The retry backoff (5 seconds, doubling) is not shortened.
#   - The not-Linked states are F003's, F005's and F006's stand-ins: "the app's registration is revoked at the bridge"
#     (the app shows "Signed out" within one access-token lifetime of its next call) and "the owner chooses "Sign In…"
#     from the menu and signs in with their Google account"; "the bridge has moved back to an API version one below the
#     app's" (the bridge on API version 3 answering this app on 4) and "the bridge is back on the app's API version".
#   - "The test sends a wipe call" is a tRPC sync.wipe call the test sends straight to the bridge's public address with
#     the credential and API version the step names. "The test sends a well-formed sync call", "Claude Code", "the access
#     token of an app the owner revoked", "the app's test token" and "the test records every field" are F005's.
#   - "Closes the alert" makes F004's alert stand-in answer as macOS does when the owner presses Escape: with the alert's
#     cancel button. "Revoke…" in Claude Code's submenu opens F004's revoke alert.
#   - "The app's wait for a chat link" is F005's 2 minutes, not shortened in round 2.
#
# Interpretations (not blocking): which percents the menu shows between 0% and the finish is not pinned beyond never
# falling and staying at 99 or below, since the menu republishes only when a line's text changes. "Monthly" is a
# fixed 30 days and "Weekly" a fixed 7 days (decided 2026-12-02); TS006 first moves the clock just short of the interval (6 and 29 days) and expects no wipe call, then past it. Following the overview-review
# advisories, a push call counts as a retry, and is not judged for "history already in the copy", only when its range
# starts at or below the saved attempted-up-to ROWID (TS002 asserts no prompt after a resume on a fresh load); and the
# prompt set by a fresh load is saved in the same write that finishes the load and clears the already-stored flag, so
# TS007's fresh-install row sees it once the load ends and after a restart.
#
# Round 2 interpretations (not blocking): "Rebuild unfinished: resuming…" clears only when the bridge confirms a wipe
# or push call of the rebuild (overview, Menu), so a run of rows with nothing to send does not clear it (TS013), and it
# shows again whenever a wipe or push call of the rebuild fails or times out and waits to retry (TS012). Outside Linked,
# "Rebuild unfinished: resumes when linked" comes right after the state's action item, or after its detail line in a
# state with no action besides Quit (TS014). A scheduled rebuild that falls due while not linked has not started, so no
# unfinished line shows outside Linked (TS016). The app's log line for a message left out by the 1,500-byte check uses
# the wording the app already logs for left-out rows; TS010 pins only its count, its ROWID and that it quotes no ID.
#
# Coverage: Balanced (round 2). Round 1 (TS001-TS008, Happy Path Only) covered the happy paths. Round 2 (TS009-TS019)
# adds: a load over a row with no chat link at or below its target and over newest rows deleted mid-load; Messages IDs
# over 1,500 UTF-8 bytes but within 1,500 UTF-16 units; Cancel in or closing the rebuild alert, and the one-alert gate
# both ways; wipe and push calls that fail or hang mid-rebuild; the unfinished line held until a confirmed call after a
# restart; an unfinished rebuild while signed out or at the redeploy status ("Rebuild unfinished: resumes when linked");
# the wipe refusing a connector token, a revoked app and an old API version; a scheduled rebuild that falls due while
# signed out; the moved-backwards signals that must not prompt (the newest rows deleted, a missing row at the watermark,
# a retried call); and the privacy of the resumed, upgrade and catch-up loads and a resumed rebuild. TS003 already
# covers the upgrade load's no-prompt. Left for a Comprehensive pass: the folder watch re-armed on a later pass; a
# rebuild asked for during a plain load; the rebuild alert answered after the menu left Linked or after a rebuild
# started; a schedule chosen or switched between Weekly and Monthly during a rebuild; a chat.db with no sqlite_sequence
# row; the other not-Linked states (network down, bridge unreachable, keychain locked) during an unfinished rebuild; a
# wipe call with no token or one API version above; and IDs over the byte limit in chat GUIDs and tapback targets.
#
# Cross-feature note (decided Q-S1 A, 2026-12-02): F007 adds the cloud-copy lines, "Rebuild Cloud Copy…" and "Rebuild
# Schedule" to the Linked menu, so the earlier tests that assert an exact Linked menu are adjusted in TSM001, keeping
# their outcomes, as F004 adjusted F003 TS008: F004 TS001's "the menu reads, in order" table, F004 TS013's Linked menu
# table, and F003's Linked menu checks in menu.test.ts. The earlier specs.feature wording is updated to match in the same
# commit as those test changes. F006 TS024's "texted the owner before the app was first linked, so it is not in the cloud
# copy" no longer holds, because the first-run load now stores that text; its stand-in becomes a text the test deletes
# from the cloud copy as an administrator after it synced, with the scenario's outcomes unchanged. F005 and F006
# scenarios whose fixture chat.db holds rows before the link now see those rows loaded; their suites are rerun to find
# any count that moves. API_VERSION moves from 3 to 4; F006 TS021's "one below the app's" still holds.
#
# Manual verification on production (owner, optional, not automated): a rebuild of the production copy finishes, and
# the outbox and connected apps still work afterwards.

Feature: History Load and Rebuild

  #---------------------------------------------------------------------------
  # TSM001: First-Run History Load
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: Linking the app to a fresh bridge sends the whole Messages history in order, with the menu's progress, then keeps syncing live
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the Mac's Messages database holds the fixture history
    And a test reader is watching the cloud copy
    When the owner links the app to the bridge
    And "+15551234567" texts the owner "Written during the load" once the bridge has confirmed the app's first push call
    Then within 60 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, "Written during the load" included
    And the app made more than one push call, each carrying at most 200 items in at most 1 MiB, in rising ROWID order, with no ROWID carried by two calls
    And at no point did the test reader see a message stored without every message of a lower ROWID
    And the test reader saw "Written during the load" stored after every message of the fixture history
    And the cloud-copy lines the menu showed were "Loading history… 0%", then "Loading history… <p>%" lines whose percent never fell and was never above 99, then "Cloud copy up to date"
    When the owner opens the menu-bar menu
    Then the menu reads, in order:
      | line                                     | can be chosen |
      | Linked                                   | no            |
      | Bridge: <the emulator's Hosting host>    | no            |
      | (separator)                              |               |
      | Cloud copy up to date                    | no            |
      | Rebuild Cloud Copy…                      | yes           |
      | Rebuild Schedule                         | yes           |
      | (separator)                              |               |
      | Connected Apps                           | no            |
      | iMessage Fire Bridge for Mac — this Mac  | yes           |
      | (separator)                              |               |
      | Quit iMessage Fire Bridge                | yes           |
    And "Rebuild Schedule" opens a submenu reading "Off", selected, then "Weekly" and "Monthly", each of which can be chosen
    And the menu-bar tooltip reads "iMessage Fire Bridge: Linked" and the icon is the solid envelope
    When "+15551234567" texts the owner "After the load"
    Then within 5 seconds the cloud copy holds "After the load" exactly once
    And the menu still shows "Cloud copy up to date" and no rebuild prompt

  @TS002 @happyPath @status_done
  Scenario: The owner quits during the history load, and on the next start it picks up after the last confirmed row with no gap and no duplicate
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the Mac's Messages database holds the fixture history
    And a test reader is watching the cloud copy
    And the owner has linked the app to the bridge
    And the app is stopped after its 3rd confirmed push call, while the menu showed "Loading history… <p>%"
    When the app's main process is started again
    Then the first cloud-copy line the menu shows is "Loading history… <q>%", with q at least p
    And the app's first push call after the start carries, first, the lowest ROWID of a fixture message above the highest ROWID the 3rd call carried
    And within 60 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database
    And no ROWID was carried by two of the app's push calls, across the stop
    And at no point did the test reader see a message stored without every message of a lower ROWID
    And the menu shows no rebuild prompt
    When "+15551234567" texts the owner "After the resume"
    Then within 5 seconds the cloud copy holds "After the resume" exactly once

  @TS003 @happyPath @status_done
  Scenario: After updating, an app that already synced live under F006 loads the earlier history once, without moving a chat's last-message time back
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" with 300 texts that are not in the cloud copy
    And "+15551234567" then texted the owner 20 texts, which are in the cloud copy, the newest "Latest live text"
    And the test records every field of those 20 messages and of the chat
    And the app's main process is stopped, and the app's watermark file is replaced by a watermark file from F006 whose rowid is that of "Latest live text"
    And a test reader is watching the cloud copy's chats
    When the app's main process is started again
    Then the cloud-copy lines the menu shows include "Loading history… <p>%"
    And within 30 seconds the menu shows "Cloud copy up to date"
    And the cloud copy holds the 300 earlier texts, each exactly once under its Messages ID, and holds exactly 320 messages
    And the 20 messages have every field as recorded, updatedAt included
    And the chat's lastMessageAt is "Latest live text"'s sent time, and the test reader never saw it earlier than that
    And the menu shows no rebuild prompt
    When the app is restarted
    Then 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the restart are only "Cloud copy up to date"
    And the app has made no push call since the restart
    When "+15551234567" texts the owner "After the update"
    Then within 5 seconds the cloud copy holds "After the update", and the cloud copy holds exactly 321 messages

  @TS009 @edgePath @status_pending
  Scenario: A history load over a text Messages never filed under a chat, whose newest texts are deleted while it runs, finishes promptly with everything else stored, and new texts still wait for their chat link
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the Mac's Messages database holds a small history of 500 texts, except that the 100th was written with no chat link
    And a test reader is watching the cloud copy
    When the owner links the app to the bridge
    And the newest 2 texts are deleted from the Mac's Messages database while the bridge's answer to the app's 1st push call is held, and that answer is then released
    Then within 30 seconds the menu shows "Cloud copy up to date"
    And the cloud copy holds the 497 texts that are still in the Mac's Messages database with their chat link, each exactly once under its Messages ID, and no other message
    And at no point did the test reader see a message stored without every message of a lower ROWID that the cloud copy ends up holding
    And the app's log holds a line counting 1 skipped row, with its ROWID and no text
    And the menu shows no rebuild prompt
    When the app is restarted
    Then 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the restart are only "Cloud copy up to date"
    And the app has made no push call since the restart
    When "+15551234567" texts the owner "Unfiled later", written with no chat link yet
    And "+15551234567" texts the owner "Filed later"
    Then after 5 seconds neither text is in the cloud copy
    When Messages adds "Unfiled later"'s chat link
    Then within 5 seconds the cloud copy holds "Unfiled later" and "Filed later", each exactly once
    And the test reader saw "Unfiled later" stored before "Filed later"

  @TS010 @edgePath @status_pending
  Scenario: A history load over a Messages ID longer than 1,500 bytes leaves that message out and carries on, and the bridge refuses such an ID sent to it directly
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a small history of 300 texts, among them "Long ID", whose Messages ID is a two-byte ID of 1,000 characters, and later "Reply to it", an inline reply naming "Long ID"
    When the owner links the app to the bridge
    Then within 30 seconds the menu shows "Cloud copy up to date"
    And the cloud copy holds the other 299 texts, each exactly once under its Messages ID, and no message for "Long ID"
    And "Reply to it" has text "Reply to it" and replyToGuid null
    And the app's log holds a line counting 1 message left out, with its ROWID, and a line counting 1 reply stored without the message it answers, with its ROWID
    And neither the app's log nor the bridge's log contains any part of "Long ID"'s Messages ID
    And the menu shows no rebuild prompt
    When the test sends, with the app's test token at the bridge's API version, a well-formed sync call of a new message whose Messages ID is a two-byte ID of 751 characters
    Then the answer is a bad request (400)
    And the cloud copy holds exactly 299 messages, and the bridge's log holds no "sync pushed" line for that call
    And neither the answer nor the bridge's log contains any part of that Messages ID
    When the test sends, with the same token, a well-formed sync call of a new message whose Messages ID is a two-byte ID of 750 characters
    Then the cloud copy holds that message under that Messages ID, and holds exactly 300 messages
    When "+15551234567" texts the owner "After the load"
    Then within 5 seconds the cloud copy holds "After the load" exactly once

  #---------------------------------------------------------------------------
  # TSM002: Rebuilding the Cloud Copy on Demand
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_done
  Scenario: The owner rebuilds the cloud copy from the menu, which replaces every message and chat with a fresh copy from the Mac and leaves every other record as it was
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the fixture history
    And the app is linked as the owner, and the app's history load has finished
    And the cloud copy holds the cloud copy's stray documents
    And the bridge holds the bridge's other records
    And an outbox listener is open
    When the owner chooses "Rebuild Cloud Copy…" from the menu
    Then a confirmation alert of type warning shows the message "Rebuild the cloud copy?"
    And its detail reads "Every message and chat in the cloud copy is deleted, then loaded again from this Mac. This takes a few minutes, and the copy is empty or incomplete until it finishes. Send requests, settings, the trusted list and connected apps are not changed."
    And its buttons are "Cancel", the default and cancel button, and "Rebuild"
    When the owner chooses "Rebuild"
    And "+15551234567" texts the owner "During the rebuild" while the bridge's answer to the app's 2nd wipe call is held, and that answer is then released
    Then within 90 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, "During the rebuild" included
    And the forged message and the message deleted from chat.db are gone, "Hiking Crew" has its display name from chat.db, and the emptied text has its love again
    And the bridge's other records are each unchanged, field for field, and the outbox listener saw no change
    And the cloud-copy lines the menu showed were "Rebuilding: removing old copy…", then "Rebuilding: removing old copy… <n> removed" lines whose count only rose and ended at the number of documents the bridge deleted, then "Rebuilding: reloading… <p>%" lines whose percent never fell and was never above 99, then "Cloud copy up to date"
    And while the menu showed a "Rebuilding:" line, "Rebuild Cloud Copy…" could not be chosen
    And the app made more than one wipe call, one at a time, all of them before the rebuild's first push call
    And the bridge's log holds, for each wipe call, a line "sync wiped: messages=<n> chats=<n> client=<the app's client ID>", each line counting at most 400 documents
    When "+15551234567" texts the owner "After the rebuild"
    Then within 5 seconds the cloud copy holds "After the rebuild" exactly once
    And the menu shows "Cloud copy up to date" and "Rebuild Cloud Copy…" can be chosen again

  @TS005 @happyPath @status_done
  Scenario Outline: The owner quits during a rebuild's <phase>, and on the next start the menu says the rebuild is unfinished, and it finishes with nothing lost
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the fixture history
    And the app is linked as the owner, and the app's history load has finished
    And the cloud copy holds the cloud copy's stray documents
    And the bridge holds the bridge's other records
    And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    And the app is stopped after its <stopped after>
    And "+15551234567" texts the owner "While the app was stopped"
    When the app's main process is started again
    Then the first cloud-copy line the menu shows is "Rebuild unfinished: resuming…", and "Rebuild Cloud Copy…" cannot be chosen
    And the next cloud-copy line the menu shows is <resumed line>
    And within 90 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, "While the app was stopped" included
    And the forged message and the message deleted from chat.db are gone
    And the bridge's other records are each unchanged, field for field
    And the app's wipe calls since the start <wipe calls>
    When "+15551234567" texts the owner "After the rebuild"
    Then within 5 seconds the cloud copy holds "After the rebuild" exactly once

    Examples:
      | phase              | stopped after            | resumed line                                                             | wipe calls                                         |
      | removing old copy  | 1st confirmed wipe call of the rebuild | "Rebuilding: removing old copy… <n> removed", n counting only this run's deletes | all came before its first push call                 |
      | reload             | 2nd confirmed push call of the rebuild | "Rebuilding: reloading… <p>%", p at least the percent shown before the stop      | are none                                           |

  @TS011 @errorPath @status_pending
  Scenario Outline: When <dismissal>, nothing is deleted and no rebuild starts
    Given the bridge is running on the emulator suite behind its public address
    And Claude Code is connected
    And the Mac's Messages database holds a small history of 500 texts
    And the app is linked as the owner, and its history load has finished
    And the cloud copy holds a forged message
    And the test records every field of every message and chat in the cloud copy
    And the bridge holds the bridge's other records
    When <dismissal>
    Then <alerts shown>
    And 10 seconds later the app has made no wipe call, and the menu shows "Cloud copy up to date" and no "Rebuilding:" or "Rebuild unfinished" line
    And "Rebuild Cloud Copy…" can be chosen
    And the cloud copy holds every message and chat as recorded, field for field, the forged message included
    And the bridge's other records are each unchanged, field for field
    And Claude Code's next tool call confirms the caller is the owner

    Examples:
      | dismissal                                                                                                                                     | alerts shown                                                                         |
      | the owner chooses "Rebuild Cloud Copy…" from the menu and then "Cancel" in the alert                                                          | exactly one alert was shown, with the message "Rebuild the cloud copy?"              |
      | the owner chooses "Rebuild Cloud Copy…" from the menu and then closes the alert                                                               | exactly one alert was shown, with the message "Rebuild the cloud copy?"              |
      | the owner chooses "Revoke…" in Claude Code's submenu, then "Rebuild Cloud Copy…" from the menu while that alert is open, and then "Cancel" in the open alert | exactly one alert was shown, with the message "Revoke “Claude Code”?", and the app made no revoke call |
      | the owner chooses "Rebuild Cloud Copy…" from the menu, then "Revoke…" in Claude Code's submenu while that alert is open, and then "Cancel" in the open alert | exactly one alert was shown, with the message "Rebuild the cloud copy?", and the app made no revoke call |

  @TS012 @errorPath @status_pending
  Scenario Outline: When <failure>, the menu says the rebuild is unfinished while the app retries that call alone, and the rebuild finishes once the bridge answers again
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a small history of 500 texts
    And the app is linked as the owner, and its history load has finished
    And the cloud copy holds a forged message
    And the bridge holds the bridge's other records
    And <failure setup>
    When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    Then within 30 seconds the menu shows "Rebuild unfinished: resuming…", and "Rebuild Cloud Copy…" cannot be chosen
    And 30 seconds later the menu still shows "Rebuild unfinished: resuming…"
    And since the call first failed, the app has tried it again at least twice and has made no other sync call
    When "+15551234567" texts the owner "During the failure"
    And the bridge answers the app's sync calls again
    Then the next cloud-copy line the menu shows is <resumed line>
    And within 90 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, "During the failure" included, and the forged message is gone
    And the bridge's other records are each unchanged, field for field
    And all of the rebuild's wipe calls came before its first push call
    When "+15551234567" texts the owner "After the rebuild"
    Then within 5 seconds the cloud copy holds "After the rebuild" exactly once

    Examples:
      | failure                                             | failure setup                                                                                   | resumed line                                                                    |
      | a wipe call fails                                   | the bridge will answer the app's sync calls with a server error from the rebuild's 2nd wipe call on | "Rebuilding: removing old copy… <n> removed", n counting the documents the 1st wipe call deleted and more |
      | a wipe call gets no answer                          | the bridge will hold the app's sync calls from the rebuild's 2nd wipe call on                    | "Rebuilding: removing old copy… <n> removed", n counting the documents the 1st wipe call deleted and more |
      | a push call of the reload fails                     | the bridge will answer the app's sync calls with a server error from the rebuild's 2nd push call on | "Rebuilding: reloading… <p>%", p at least the percent shown before the failure |

  @TS013 @edgePath @status_pending
  Scenario: After a restart mid-rebuild, the menu says the rebuild is unfinished until the bridge confirms a call, even while the rows it reads carry nothing to send
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the group "Hiking Crew", whose first rows are 250 group renames, followed by 300 texts
    And the app is linked as the owner, and its history load has finished
    And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    And the app is stopped after the rebuild's wipe call that answered that the wipe is done (its 2nd confirmed wipe call)
    And the bridge will answer the app's sync calls with a server error
    When the app's main process is started again
    Then the first cloud-copy line the menu shows is "Rebuild unfinished: resuming…", and "Rebuild Cloud Copy…" cannot be chosen
    And 20 seconds later the cloud-copy lines the menu showed since the start are only "Rebuild unfinished: resuming…"
    And the cloud copy holds no messages
    When the bridge answers the app's sync calls again
    Then the next cloud-copy line the menu shows is "Rebuilding: reloading… <p>%"
    And within 60 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, and "Hiking Crew" has the display name of its last rename

  @TS014 @errorPath @status_pending
  Scenario Outline: While the app is <state> with a rebuild unfinished, the menu says it resumes when linked, and once linked again the rebuild finishes
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a small history of 500 texts
    And the app is linked as the owner, and its history load has finished
    And the cloud copy holds a forged message
    And the bridge holds the bridge's other records
    And the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    And the app is stopped after its 1st confirmed wipe call of the rebuild
    And <cause>
    When the app's main process is started again
    Then within 15 seconds the menu shows "<status line>" with the detail "<detail line>"
    When the owner opens the menu-bar menu
    Then the line right after <line before> reads "Rebuild unfinished: resumes when linked" and cannot be chosen, and a separator follows it
    And the menu shows no other cloud-copy line, no "Rebuild Cloud Copy…" and no "Rebuild Schedule"
    And the menu-bar tooltip reads "iMessage Fire Bridge: <status line>" and the icon is <icon>
    And the cloud copy still holds the documents the 1st wipe call left, and the bridge's log holds exactly one "sync wiped" line
    When the app is restarted
    Then once the menu shows "<status line>" again, it still shows "Rebuild unfinished: resumes when linked"
    When <recovery>
    Then the menu shows "Linked", and the first cloud-copy line it shows is "Rebuild unfinished: resuming…"
    And within 90 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database, and the forged message is gone
    And the bridge's other records are each unchanged, field for field
    And all of the rebuild's wipe calls came before its first push call

    Examples:
      | state                    | cause                                                            | status line                          | detail line                    | line before                    | icon                                  | recovery                                                                         |
      | signed out               | the app's registration is revoked at the bridge                  | Signed out                           | The bridge ended this sign-in. | the action "Sign In…"          | the outline envelope                  | the owner chooses "Sign In…" from the menu and signs in with their Google account |
      | at the redeploy status   | the bridge has moved back to an API version one below the app's  | Needs attention: redeploy the bridge | App API v4, bridge API v3.     | the detail line                | the attention envelope                | the bridge is back on the app's API version, and the app's main process is stopped and started again |

  @TS015 @errorPath @status_pending
  Scenario Outline: A wipe call made with <credential> is refused as <answer> and deletes nothing, while the app keeps syncing
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected and holds an access token issued for the bridge's MCP address
    And the Mac's Messages database holds a small history of 50 texts
    And the app is linked as the owner, and its history load has finished
    And the test records every field of every message and chat in the cloud copy
    And the test holds the app's test token for the bridge's public address
    When the test sends a wipe call with <credential>
    Then the answer is <answer>
    And the cloud copy holds every message and chat as recorded, field for field
    And the bridge's log holds no "sync wiped" line
    And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds

    Examples:
      | credential                                                                           | answer                                                                     |
      | Claude Code's access token for the bridge's MCP address, at the bridge's API version | not signed in (401)                                                        |
      | the access token of an app the owner revoked, at the bridge's API version            | not signed in (401)                                                        |
      | the app's test token, at an API version one below the bridge's, as an F006 app sends | an API mismatch (409 incompatible_api_version) naming the bridge's version |

  #---------------------------------------------------------------------------
  # TSM003: Rebuilding the Cloud Copy on a Schedule
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_done
  Scenario Outline: With the schedule set to <choice>, choosing it starts nothing, and once <advance> one rebuild runs with no alert
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the fixture history
    And the app is linked as the owner, and the app's history load has finished
    And the cloud copy holds the cloud copy's stray documents
    And the bridge holds the bridge's other records
    And the Mac's clock has since moved forward 40 days
    When the owner chooses "<choice>" in the menu's "Rebuild Schedule" submenu
    Then the submenu reads "Off", "Weekly" and "Monthly", with "<choice>" selected
    And no alert is shown
    And 10 seconds later the app has made no wipe call, and the menu still shows "Cloud copy up to date"
    When the app is restarted
    Then once the menu shows "Linked" again, the "Rebuild Schedule" submenu has "<choice>" selected
    When the Mac's clock moves forward <just short>, just short of the interval
    Then 10 seconds later the app has made no wipe call, and the menu still shows "Cloud copy up to date"
    When <advance>
    Then within 90 seconds the cloud-copy lines the menu showed include "Rebuilding: removing old copy…" and "Rebuilding: reloading… <p>%", and then "Cloud copy up to date"
    And no alert was shown
    And the cloud copy matches the Mac's Messages database, and the forged message and the message deleted from chat.db are gone
    And the bridge's other records are each unchanged, field for field
    And 10 seconds after the menu shows "Cloud copy up to date", the app has made exactly one run of wipe calls since the restart
    And the "Rebuild Schedule" submenu still has "<choice>" selected

    Examples:
      | choice  | just short | advance                                                                  |
      | Weekly  | 6 days     | the Mac's clock moves forward 2 days more, past the interval             |
      | Monthly | 29 days    | the Mac's clock moves forward 3 days more while the Mac sleeps, and the Mac wakes |
      | Weekly  | 6 days     | the Mac's clock moves forward 16 days more while the Mac sleeps, and the Mac wakes |

  @TS016 @edgePath @status_pending
  Scenario: A scheduled rebuild that falls due twice while the app is signed out runs once, with no alert, after the owner signs in again, and the interval starts over from its finish
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a small history of 500 texts
    And the app is linked as the owner, and its history load has finished
    And the cloud copy holds a forged message
    And the owner chose "Weekly" in the menu's "Rebuild Schedule" submenu
    And the app's registration is revoked at the bridge, and the menu then showed "Signed out"
    When the Mac's clock moves forward 15 days
    Then 10 seconds later the app has made no sync call since the menu showed "Signed out"
    And the menu shows no "Rebuild unfinished" line, and the forged message is still in the cloud copy
    When the owner chooses "Sign In…" from the menu and signs in with their Google account
    Then the menu shows "Linked"
    And within 90 seconds the cloud-copy lines the menu showed include "Rebuilding: removing old copy…" and "Rebuilding: reloading… <p>%", and then "Cloud copy up to date"
    And no alert was shown
    And the cloud copy matches the Mac's Messages database, and the forged message is gone
    And 10 seconds after the menu shows "Cloud copy up to date", the app has made exactly one run of wipe calls since the sign-in
    And the "Rebuild Schedule" submenu still has "Weekly" selected
    When the Mac's clock moves forward 6 days
    Then 10 seconds later the app has made no wipe call since that run, and the menu still shows "Cloud copy up to date"

  #---------------------------------------------------------------------------
  # TSM004: Messages History That Moved Backwards
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_done
  Scenario Outline: When <cause>, the menu recommends a rebuild while every new message still arrives, and the owner's rebuild brings the copy back in line with the Mac
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the fixture history
    And the app is linked as the owner, and the app's history load has finished
    And the app's main process is stopped
    And <change>
    When the app's main process is started again
    Then the cloud-copy lines the menu shows include "Loading history… <p>%", and "Rebuild Cloud Copy…" can be chosen while it does
    And within 60 seconds the menu shows "Cloud copy up to date"
    And <prompt shown>
    When the owner opens the menu-bar menu
    Then the menu's lines after the first separator read, in order:
      | line                                                | can be chosen |
      | Cloud copy up to date                               | no            |
      | Messages on this Mac changed. Rebuild recommended.  | no            |
      | Rebuild Cloud Copy…                                 | yes           |
      | Rebuild Schedule                                    | yes           |
    And the icon is the attention envelope and the menu-bar tooltip reads "iMessage Fire Bridge: Linked, rebuild recommended"
    When "+15551234567" texts the owner "After the change"
    Then within 5 seconds the cloud copy holds "After the change" exactly once
    When the app is restarted
    Then once the menu shows "Linked" again, it still shows "Messages on this Mac changed. Rebuild recommended." with the attention envelope
    When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    Then the first menu the app's core publishes after that shows "Rebuilding: removing old copy…" and no rebuild prompt, with the solid envelope and the tooltip "iMessage Fire Bridge: Linked"
    And within 90 seconds the menu shows "Cloud copy up to date", still with no rebuild prompt
    And the cloud copy matches the Mac's Messages database, "After the change" included

    Examples:
      | cause                                                        | change                                                                                                                                              | prompt shown                                                                                         |
      | the Mac is restored from an older backup                     | the Mac's Messages database is replaced by an older backup of it holding only its first 900 rows, whose message sequence value is 900               | the menu showed the rebuild prompt on every cloud-copy line from the first "Loading history… <p>%" line onward |
      | the newest message is a different one, as on a new Mac       | the Mac's Messages database's newest row is replaced, at the same ROWID, by a text "Different message" from "+15551234567" with a new Messages ID   | the menu showed the rebuild prompt on every cloud-copy line from the first "Loading history… <p>%" line onward, and the cloud copy holds "Different message" |
      | the app is installed afresh on a Mac whose history is already in the cloud copy | there is no watermark file                                                                                        | the menu showed no rebuild prompt until "Cloud copy up to date", and shows it from then on           |

  @TS017 @edgePath @status_pending
  Scenario: Deleting the newest messages on the Mac, including the one at the app's saved position, prompts no rebuild and starts no load, and sync carries on
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a small history of 500 texts
    And the app is linked as the owner, and its history load has finished
    When the newest 3 texts are deleted from the Mac's Messages database
    And "+15551234567" texts the owner "After the delete"
    Then within 5 seconds the cloud copy holds "After the delete" exactly once
    And the cloud copy still holds the 3 deleted texts
    And the cloud-copy lines the menu showed since the delete are only "Cloud copy up to date", and the menu shows no rebuild prompt, with the solid envelope
    When the app's main process is stopped
    And the newest 1 text, "After the delete", is deleted from the Mac's Messages database
    And the app's main process is started again
    Then 10 seconds after the menu shows "Linked" again, the cloud-copy lines the menu showed since the start are only "Cloud copy up to date"
    And the menu shows no rebuild prompt, with the solid envelope and the tooltip "iMessage Fire Bridge: Linked"
    And the app has made no push call since the start
    When "+15551234567" texts the owner "After the restart"
    Then within 5 seconds the cloud copy holds "After the restart" exactly once, and the cloud copy holds exactly 502 messages
    And the menu still shows no rebuild prompt

  @TS018 @edgePath @status_pending
  Scenario Outline: A first-run load whose push call is sent again after <cause> stores every message once and prompts no rebuild
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the Mac's Messages database holds a small history of 500 texts
    And a test reader is watching the cloud copy
    And the bridge's answer to the app's 2nd push call will be held
    When the owner links the app to the bridge
    And <event>
    Then within 60 seconds the menu shows "Cloud copy up to date"
    And the cloud copy matches the Mac's Messages database
    And the app's next push call after the held one carried, first, the lowest ROWID the held call carried
    And at no point did the test reader see a message stored without every message of a lower ROWID
    And the menu shows no rebuild prompt, with the solid envelope
    When the app is restarted
    Then once the menu shows "Linked" again, it shows "Cloud copy up to date" and no rebuild prompt

    Examples:
      | cause                                         | event                                                                                     |
      | its answer timed out                          | that answer is held past the sync call timeout, and then released                         |
      | the app stopped before it saved the answer    | the app's main process is stopped while that answer is held, and then started again       |

  #---------------------------------------------------------------------------
  # TSM005: Keeping Loads and Rebuilds Private
  #---------------------------------------------------------------------------

  @TS008 @happyPath @status_done
  Scenario: A history load and a rebuild of a sentinel history leave no text, handle, name, GUID or Messages ID in either log, and the wipe answers with counts only
    Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy
    And the Mac's Messages database holds 250 texts in a group chat whose name, chat GUID, members' handles and Contacts names, texts and Messages IDs are sentinels
    When the owner links the app to the bridge
    Then within 30 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's Messages database
    When the owner chooses "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert
    Then within 60 seconds the menu shows "Cloud copy up to date", and the cloud copy matches the Mac's Messages database
    And the app's log holds lines for the load and the rebuild that carry counts, ROWID ranges, phases and durations
    And the bridge's log holds a "sync wiped: messages=<n> chats=<n> client=<the app's client ID>" line for each wipe call
    And each answer to the app's wipe calls, as the test stand-in records it, holds only the count deleted and whether it is done
    And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel

  @TS019 @edgePath @status_pending
  Scenario Outline: <kind> of a sentinel history leaves no text, handle, name, GUID or Messages ID in either log, and its answers carry counts only
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds the sentinel history
    And <before>
    When the app's main process is started again
    Then within 30 seconds the menu shows "Cloud copy up to date"
    And <copy outcome>
    And the app's log holds lines for the <log subject> that carry counts, ROWID ranges, phases and durations
    And each answer to the app's sync calls since the start, as the test stand-in records it, holds only counts and, for a wipe call, whether it is done
    And neither the app's log, the bridge's log nor any recorded answer contains any part of any sentinel

    Examples:
      | kind                    | before                                                                                                                                                                                | copy outcome                                                                                           | log subject                          |
      | A resumed first-run load | the cloud copy is empty, the owner has linked the app to the bridge, and the app is stopped after its 1st confirmed push call                                                          | the cloud copy matches the Mac's Messages database                                                     | resumed load                         |
      | An upgrade load          | the app is linked as the owner, its history load has finished, and with the app's main process stopped the app's watermark file is replaced by a watermark file from F006 whose rowid is the newest text's | the cloud copy matches the Mac's Messages database, and the menu shows no rebuild prompt               | upgrade load                         |
      | A catch-up load          | the app is linked as the owner, its history load has finished, and with the app's main process stopped the Mac's Messages database is replaced by an older backup of it holding only its first 200 rows, whose message sequence value is 200 | the cloud copy holds every message of the Mac's Messages database, and the menu shows the rebuild prompt | moved-backwards check and the catch-up load |
      | A resumed rebuild        | the app is linked as the owner, its history load has finished, the owner chose "Rebuild Cloud Copy…" from the menu and then "Rebuild" in the alert, and the app is stopped after its 1st confirmed wipe call of the rebuild | the cloud copy matches the Mac's Messages database                                                     | resumed rebuild's reload             |
