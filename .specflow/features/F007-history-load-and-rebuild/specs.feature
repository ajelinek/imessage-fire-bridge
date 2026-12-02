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
#     submenu radio item "selected" is the checked one. "The solid envelope" and "the attention envelope" are F003's
#     icon variants.
#   - "Within <n> seconds" is timed from the step's action. Numbers in the menu are formatted for en-US (for example
#     "1,104 removed").
#
# Interpretations (not blocking): which percents the menu shows between 0% and the finish is not pinned beyond never
# falling and staying at 99 or below, since the menu republishes only when a line's text changes. "Monthly" is a
# fixed 30 days and "Weekly" a fixed 7 days (decided 2026-12-02); TS006 first moves the clock just short of the interval (6 and 29 days) and expects no wipe call, then past it. Following the overview-review
# advisories, a push call counts as a retry, and is not judged for "history already in the copy", only when its range
# starts at or below the saved attempted-up-to ROWID (TS002 asserts no prompt after a resume on a fresh load); and the
# prompt set by a fresh load is saved in the same write that finishes the load and clears the already-stored flag, so
# TS007's fresh-install row sees it once the load ends and after a restart.
#
# Coverage: Happy Path Only (round 1, TS001-TS008). Left for a Balanced pass: choosing Cancel in or closing the rebuild
# alert; a click on the Rebuild item while another alert is open; a wipe call that fails or times out mid-rebuild; the
# unfinished rebuild while signed out or otherwise not Linked ("Rebuild unfinished: resumes when linked"); a scheduled
# rebuild that falls due while not linked; the moved-backwards signals that must not prompt (the newest rows deleted,
# a missing row at the watermark, a retried call, an upgrade load); a row with no chat link at or below the load's
# target; the newest row deleted mid-load; Messages IDs over 1,500 UTF-8 bytes but within 1,500 UTF-16 units; the wipe
# refusing a connector token (audience /mcp) and an old API version; and the folder watch re-armed on a later pass.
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

  @TS001 @happyPath @status_pending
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

  @TS002 @happyPath @status_pending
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

  @TS003 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM002: Rebuilding the Cloud Copy on Demand
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_pending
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

  @TS005 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM003: Rebuilding the Cloud Copy on a Schedule
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM004: Messages History That Moved Backwards
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM005: Keeping Loads and Rebuilds Private
  #---------------------------------------------------------------------------

  @TS008 @happyPath @status_pending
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
