# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting) and Vitest, never the
# production project, with the same fixtures and stand-ins as F005's specs.feature: the emulator build of the app,
# F003's link ("the app is linked as the owner"), the fixture chat.db and fixture Contacts the test builds with
# node:sqlite in temporary folders the app is pointed at, the cloud copy read as an administrator, "within 5
# seconds", "restarting the app", "the Mac sleeps / wakes", the lengthened safety poll in the catch-up module, the
# app's log, the bridge's log, sentinels and the owner-claim session. No scenario opens the real chat.db or
# Contacts, and no scenario sends a message.
#
# The fixture chat.db also has the columns F006 reads: date_edited, date_retracted, associated_message_emoji,
# thread_originator_guid and reply_to_guid (associated_message_type and associated_message_guid are F005's). Every
# change below is written as Messages writes it, touching chat.db-wal, with times in Apple-epoch nanoseconds:
#   - "<Someone> edits <message> to <text>" rewrites that existing row's body (the text column, or the attributedBody
#     blob with a NULL text column when the step says "stored only in the attributed body", built as in F005) and
#     sets date_edited to the current time. Only the sender of a message edits or unsends it.
#   - "<Someone> unsends <message>" empties that row's text and attributedBody. "As this macOS writes it" also sets
#     date_edited to the current time and leaves date_retracted unset; "with a retract time" sets date_retracted to
#     the current time and leaves date_edited unset.
#   - "<Someone> <kind>s <message> with a tapback" writes a new row in that chat with associated_message_type 2000
#     (love), 2001 (like), 2002 (dislike), 2003 (laugh), 2004 (emphasize), 2005 (question) or 2006 (emoji, with the
#     emoji in associated_message_emoji), and associated_message_guid "p:0/<target's Messages ID>" unless the step
#     names another form. "Takes back" writes the matching 3000-3006 row. The tapback's own text is the quote
#     Messages writes ("Loved “…”"). "From the Mac" or "from the owner's iPhone" sets is_from_me.
#   - "Messages records <message> delivered / read" sets that row's date_delivered / date_read to the current time,
#     unless the step gives another time.
#   - "<Someone> replies inline to <message> with <text>" writes a new message row whose thread_originator_guid is
#     that message's Messages ID, and whose reply_to_guid is the chat's previous message's, as Messages sets it on
#     most rows. A plain text "after it" gets the same reply_to_guid link and no thread_originator_guid.
# "Within 5 seconds" is timed from the moment the change is written. "A new updatedAt" is later than the value the
# document held just before the change. A field the step does not name is not checked by that step. "The cloud copy
# holds exactly N messages" counts message documents: a tapback, edit, unsend or receipt never adds one.
# Messages are named by the text they were first written with, even after an edit.
# "The test stand-in" is F005's recorder in front of the Hosting emulator for the app's sync calls (/trpc); in TS009 it
# also records each answer's body. "A sentinel emoji sequence" is a multi-character emoji sequence the test picks that
# is within the bridge's emoji length limit and appears nowhere else in the scenario.
# F008 (attachments) is not built yet, so where a step says the stored message "has an attachments entry", the test
# writes one attachments entry onto that document as an administrator after the message first syncs, standing in for
# F008.
#
# Round 2 steps and stand-ins (TS010-TS025):
#   - "<Someone> texted the owner <text> before the app was first linked, so it is not in the cloud copy" writes that
#     row before the app first links, so F005's first watermark is above it and it is never stored.
#   - "The app's watermark file" is the file F005 keeps its watermark in, which from F006 also holds the change cursor.
#     "A watermark file from F005" holds this bridge's address and a rowid only, with no change cursor; "no watermark
#     file" removes it, as on the app's first start. Either is set while the app's main process is stopped.
#   - "Stamped <duration> before <time>" or "stamped <duration> ahead of the Mac's clock" writes that time in place of
#     the current time. "The Mac's clock" is the time the app reads as now. "chat.db's newest change time" is the latest
#     date_edited, date_retracted, date_delivered or date_read in the fixture chat.db.
#   - "Messages sets <message>'s delivered and read times back to unset" writes 0 to that row's date_delivered and
#     date_read.
#   - "An older macOS's Messages database" is the fixture chat.db without the date_edited, date_retracted,
#     associated_message_emoji and thread_originator_guid columns.
#   - "An inline reply naming <Messages ID>" writes a new message row whose thread_originator_guid is that string; no
#     message with that ID exists. "A tapback addressed as <Messages ID>" sets associated_message_guid to it.
#   - "A member whose handle is <value>" is a handle row with that id, linked to the chat as a participant. "A
#     Contacts card whose name is <n> characters" is a card for that handle in the fixture Contacts. A value "made of a
#     sentinel" is a sentinel repeated and cut to that length. "Contains no part of a sentinel" is F005's: no run of 8 or
#     more of its characters.
#   - Failing and missing answers are F005's test stand-in steps, applying only to the app's sync calls: "the bridge
#     will answer the app's first sync call and then answer its sync calls with a server error", "the bridge answers the
#     app's sync calls again", "the bridge stops answering" / "the bridge answers again" and "the Mac has no network" /
#     "the network returns". "The bridge has moved back to an API version one below the app's" answers the app's sync
#     calls as the bridge on that version would (409 incompatible_api_version, naming its own version), as an F005
#     bridge (API version 2) answers this app (API version 3); "the bridge is back on the app's API version" ends it.
#     The safety poll is lengthened in TSM004 as in F005's catch-up module; the retry backoff is not shortened.
#   - "The test sends a sync call", "Claude Code", "the access token of an app the owner revoked", "the app's test
#     token", "the test records every field of <message>" and "every field as recorded" are F005's. "A well-formed sync
#     call carrying <items> for <message>" carries only those updates and reactions, built as the app builds them, with
#     no messages and no chats.
#   - The test stand-in also records each answer's body in TS024.
#
# Interpretations (not blocking): an edit recomputes isOtp from the new text, so an edit that removes a code turns it
# false (overview, Resolved Assumptions). A tapback on one part of a multi-part message ("p:1/…") is stored on the
# message as a whole. The bridge's log line format is not pinned here beyond holding counts only, so F005's TS007
# line ("sync pushed: messages=… chats=… client=…") keeps holding for calls that carry only new messages.
# Round 2: what a message first stored after it was unsent holds in editedAt is not pinned (TS010). The app's log line
# wording for a trimmed or withheld value is not pinned beyond counting it with ROWIDs and no content. In TS025, how a
# member whose handle the bridge would refuse appears in its chat's participants is not pinned beyond the chat being
# stored, and "200 of the 201" are the first 200 as the app reads them from chat.db. A change made more than 24 hours
# before chat.db's newest change time on a first run is not sent (TS016), the overview's accepted limit, left for
# F007's rebuild.
#
# Coverage: Balanced (round 2). Round 1 (TS001-TS009) covered the happy paths. Round 2 (TS010-TS025) adds: messages
# first stored after an unsend, and with no change at all (editedAt, retractedAt and replyToGuid null); replayed tapback
# chunks and take-backs that match nothing writing nothing; tapbacks the app must drop; a receipt stamped in the future
# and receipt times that later read as unset; the first run with no saved change cursor; a call failing partway through
# a change catch-up, and the bridge or the network being down; reply IDs the app must withhold and an older macOS's
# chat.db; an F005 bridge's API mismatch, refused credentials and the call's limits for updates and reactions; changes
# to messages that were never stored; and the rows the bridge would refuse syncing without stalling (Q1). Left for a
# Comprehensive pass: a tapback written before its target (odd iCloud backfill order), a change skewed by more than 24
# hours outside a first run, a session renewal or a timeout during a change catch-up, and the backoff's cap.
#
# Cross-feature note: no F002-F005 scenario changes. Tapbacks still never become messages (F005 TS004, TS006 hold);
# from F006 they also appear in their target's reactions, which those scenarios do not check. F005 TS016's "no
# messages" row still holds: that call carries no updates or reactions either. Q1 changes no F005 outcome: no F005
# scenario asserted that a refused row stalls sync.
#
# Manual verification on production (not scenarios, never automated against production; on the owner's Mac,
# read-only): an edit, an unsend, a tapback and a read receipt on a test conversation each show up on the production
# document within seconds.

Feature: Edits, Unsends, Reactions and Receipts

  #---------------------------------------------------------------------------
  # TSM001: Edits and Unsends Reach the Stored Message
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: The owner fixes a typo from their iPhone, and the stored message shows the new text once and stays that way across later passes and a restart
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "Dinner at 6?" from the owner's iPhone to "+15551234567", which is in the cloud copy with text "Dinner at 6?"
    When the owner edits "Dinner at 6?" to "Dinner at 7?" from the owner's iPhone
    Then within 5 seconds that message in the cloud copy, under the same Messages ID, has:
      | field     | value                                       |
      | text      | Dinner at 7?                                |
      | isOtp     | false                                       |
      | editedAt  | the row's edit time, to the millisecond     |
      | updatedAt | a new updatedAt                             |
    And its rowid, chatGuid, isFromMe, sentAt and service are unchanged
    And the cloud copy holds exactly 1 message
    When "+15551234567" texts the owner "Perfect"
    Then within 5 seconds the cloud copy holds "Perfect"
    And "Dinner at 7?" still has the same text, editedAt and updatedAt as after its edit
    When the app is restarted
    Then 10 seconds after the menu shows "Linked" again, "Dinner at 7?" still has the same text, editedAt and updatedAt as after its edit
    And the cloud copy holds exactly 2 messages

  @TS002 @happyPath @status_done
  Scenario Outline: An edit to "<edited>" <form> is stored with that text and isOtp <flagged>
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And <sender> sent "<original>", which is in the cloud copy with isOtp <before>
    When <sender> edits "<original>" to "<edited>" <form>
    Then within 5 seconds that message in the cloud copy has text "<edited>", isOtp <flagged>, editedAt the row's edit time and a new updatedAt
    And the cloud copy holds exactly 1 message

    Examples:
      | sender                                  | original            | before | edited               | form                                 | flagged |
      | "+15551234567"                          | Your code is coming | false  | Your code is 482913  | in the text column                   | true    |
      | the owner, from the owner's iPhone      | Running late        | false  | Running late, 10 min | stored only in the attributed body   | false   |
      | "+15551234567"                          | Code: 482913        | true   | Never mind           | in the text column                   | false   |

  @TS003 @happyPath @status_done
  Scenario Outline: An unsent message, <shape>, keeps its place, its tapbacks and its attachments but loses its text
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "Wrong chat, sorry" from the owner's iPhone to "+15551234567", which is in the cloud copy
    And "+15551234567" loves "Wrong chat, sorry" with a tapback, which is in its reactions in the cloud copy
    And the stored message has an attachments entry
    When the owner unsends "Wrong chat, sorry" from the owner's iPhone, <shape>
    Then within 5 seconds that message in the cloud copy, under the same Messages ID, has text null, retractedAt <retracted> and a new updatedAt
    And its rowid, chatGuid, isFromMe and sentAt are unchanged
    And its reactions still hold exactly the love from "+15551234567"
    And its attachments still hold exactly the attachments entry
    And the cloud copy holds exactly 1 message

    Examples:
      | shape                       | retracted                                   |
      | as this macOS writes it     | the row's edit time, to the millisecond     |
      | with a retract time         | the row's retract time, to the millisecond  |

  @TS010 @edgePath @status_pending
  Scenario Outline: A text the app first reads after <history> is stored as Messages now holds it, and later passes leave it as it is
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the app's main process is stopped
    When "+15551234567" texts the owner "Lunch at noon?"
    And <change>
    And the app's main process is started again
    Then within 10 seconds the cloud copy holds that text exactly once, under its Messages ID, with:
      | field       | value         |
      | text        | <text>        |
      | retractedAt | <retractedAt> |
      | editedAt    | <editedAt>    |
      | replyToGuid | null          |
    And the cloud copy holds exactly 1 message
    When "+15551234567" texts the owner "Next"
    Then within 5 seconds the cloud copy holds "Next", and "Lunch at noon?" still has the same text, retractedAt and updatedAt as when it was first stored

    Examples:
      | history                         | change                                                         | text           | retractedAt                                 | editedAt                     |
      | nothing else happened to it     | nothing else happens to it                                     | Lunch at noon? | null                                        | null                         |
      | it was unsent                   | "+15551234567" unsends "Lunch at noon?", as this macOS writes it | null           | the row's edit time, to the millisecond     | not checked                  |
      | it was unsent with a retract time | "+15551234567" unsends "Lunch at noon?", with a retract time   | null           | the row's retract time, to the millisecond  | null                         |

  #---------------------------------------------------------------------------
  # TSM002: Tapbacks Show on the Message They React To
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_done
  Scenario Outline: <who> <kind>s a text with a tapback addressed as <reference>, and it shows on that text as a "<type>" from <from>
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Trailhead at 8?" and the owner replied "Sounds good" from the owner's iPhone, both in the cloud copy with no reactions
    When <who> <kind>s <target> with a tapback addressed as <reference>
    Then within 5 seconds <target> in the cloud copy has a new updatedAt and reactions holding exactly one entry: from <from>, type "<type>", <emoji>, at the tapback's sent time to the millisecond
    And the other text still has no reactions and the same updatedAt as before
    And the cloud copy holds exactly 2 messages, and none of them is the tapback
    And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds

    Examples:
      | who                                 | kind      | target            | reference                       | type      | from            | emoji           |
      | "+15551234567"                      | love      | "Sounds good"     | "p:0/" and its Messages ID      | love      | "+15551234567"  | no emoji        |
      | "+15551234567"                      | like      | "Sounds good"     | "bp:" and its Messages ID       | like      | "+15551234567"  | no emoji        |
      | "+15551234567"                      | dislike   | "Sounds good"     | its bare Messages ID            | dislike   | "+15551234567"  | no emoji        |
      | "+15551234567"                      | laugh     | "Sounds good"     | "p:1/" and its Messages ID      | laugh     | "+15551234567"  | no emoji        |
      | "+15551234567"                      | emphasize | "Sounds good"     | "p:0/" and its Messages ID      | emphasize | "+15551234567"  | no emoji        |
      | "+15551234567"                      | question  | "Sounds good"     | "p:0/" and its Messages ID      | question  | "+15551234567"  | no emoji        |
      | "+15551234567"                      | emoji     | "Sounds good"     | "p:0/" and its Messages ID      | emoji     | "+15551234567"  | the emoji "🎉"  |
      | the owner, from the owner's iPhone  | love      | "Trailhead at 8?" | "p:0/" and its Messages ID      | love      | "me"            | no emoji        |

  @TS005 @happyPath @status_done
  Scenario: In a group, a tapback synced with its text, a changed tapback, a second person's tapback and a taken-back tapback leave one entry per person on the text, and the chat is not rewritten
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds an iMessage group chat named "Hiking Crew" with "+15551234567" and "bob@example.com"
    And the app is linked as the owner
    When, in one transaction, "bob@example.com" texts "Trailhead at 8?" in "Hiking Crew" and "+15551234567" loves it with a tapback, so the app's watch sees both rows in one sync pass
    Then within 5 seconds the cloud copy holds "Trailhead at 8?" with reactions holding exactly one entry: from "+15551234567", type "love", at the love's sent time
    And the cloud copy holds exactly 1 message
    And the test notes the chat in the cloud copy as it is now
    When "+15551234567" laughs at "Trailhead at 8?" with a tapback
    Then within 5 seconds its reactions hold exactly one entry: from "+15551234567", type "laugh", at the laugh's sent time
    When the owner likes "Trailhead at 8?" with a tapback from the Mac
    Then within 5 seconds its reactions hold exactly two entries, in any order: from "+15551234567", type "laugh"; and from "me", type "like", at the like's sent time
    When "+15551234567" takes back the laugh on "Trailhead at 8?"
    Then within 5 seconds its reactions hold exactly one entry: from "me", type "like"
    And its updatedAt moved with each of the three changes after it was first stored, and its text, sentAt and senderHandle are unchanged
    And the cloud copy holds exactly 1 message, and none of the tapbacks is a message
    And the chat in the cloud copy is exactly as the test noted it, its lastMessageAt and syncedAt included

  @TS011 @edgePath @status_pending
  Scenario Outline: A tapback and its take-back stored once leave the text exactly as it was when <replay>
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy
    And "+15551234567" loves "Sounds good" with a tapback, which is in its reactions in the cloud copy
    When, in one transaction, "+15551234567" laughs at "Sounds good" with a tapback and then takes back the laugh, so the app's watch sees both rows in one sync pass
    Then within 5 seconds "Sounds good" in the cloud copy has no reactions and a new updatedAt
    And the test records every field of "Sounds good"
    When <replay>
    Then 10 seconds later "Sounds good" has every field as recorded, updatedAt included
    And the cloud copy holds exactly 1 message, and no tapback is a message
    When "+15551234567" texts the owner "Next"
    Then within 5 seconds the cloud copy holds "Next", and "Sounds good" still has every field as recorded

    Examples:
      | replay                                                                                                                                                           |
      | the app's main process is restarted with its watermark set back to before the laugh, as if it stopped after the bridge stored it but before it saved the watermark |
      | the app's last sync call's body is sent to the bridge again, unchanged, with the app's test token                                                                  |

  @TS012 @edgePath @status_pending
  Scenario Outline: Taking back <removal> that matches no stored tapback writes nothing, and sync carries on
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy
    And <before>
    And the test records every field of "Sounds good"
    When "+15551234567" takes back <removal> on "Sounds good"
    And "+15551234567" then texts the owner "Next"
    Then within 5 seconds the cloud copy holds "Next"
    And "Sounds good" has every field as recorded, its reactions and updatedAt included
    And the cloud copy holds exactly 2 messages

    Examples:
      | removal                       | before                                                                                                     |
      | a laugh                       | "+15551234567" loves "Sounds good" with a tapback, which is in its reactions in the cloud copy             |
      | an emoji tapback "👍"          | "+15551234567" emojis "Sounds good" with a tapback with the emoji "🎉", which is in its reactions in the cloud copy |
      | a love                        | the owner loves "Sounds good" with a tapback from the Mac, which is in its reactions in the cloud copy     |
      | a love                        | "Sounds good" is in the cloud copy with no reactions                                                       |

  @TS013 @errorPath @status_pending
  Scenario Outline: A tapback <problem> is left out and counted, and the texts after it still sync
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "Sounds good" from the owner's iPhone to "+15551234567", which is in the cloud copy with no reactions
    And the test records every field of "Sounds good"
    When "+15551234567" <tapback>
    And "+15551234567" then texts the owner "Next"
    Then within 5 seconds the cloud copy holds "Next"
    And "Sounds good" has every field as recorded, with no reactions and the same updatedAt
    And the cloud copy holds exactly 2 messages, and none of them is the tapback
    And the app's log holds a line counting 1 skipped tapback with its ROWID range
    And neither the app's log nor the bridge's log contains any part of the sentinel

    Examples:
      | problem                                                   | tapback                                                                                                                  |
      | whose emoji is longer than the bridge's limit              | emojis "Sounds good" with a tapback whose emoji is 33 characters, made of a sentinel                                     |
      | addressed to a Messages ID the bridge would refuse          | loves a message with a tapback addressed as "p:0/" and a Messages ID that contains "/", made of a sentinel               |

  #---------------------------------------------------------------------------
  # TSM003: Delivered and Read Times Reach the Stored Message
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_done
  Scenario: A sent text's delivered and read times, and a received text's read time, reach the stored messages as Messages records them
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "On my way" from the Mac to "+15551234567", which is in the cloud copy with deliveredAt null and readAt null
    And "+15551234567" texted the owner "Call me when you land", which is in the cloud copy with readAt null
    When Messages records "On my way" delivered
    Then within 5 seconds "On my way" in the cloud copy has deliveredAt the row's delivered time to the millisecond, readAt null and a new updatedAt
    When Messages records "On my way" read by "+15551234567"
    Then within 5 seconds "On my way" has readAt the row's read time to the millisecond, the same deliveredAt and a new updatedAt
    When Messages records "Call me when you land" read by the owner on the Mac
    Then within 5 seconds "Call me when you land" has readAt the row's read time to the millisecond and a new updatedAt
    And both messages still have their text, sentAt and isOtp as first stored, and no editedAt or retractedAt
    And the cloud copy holds exactly 2 messages

  @TS014 @edgePath @status_pending
  Scenario: A read time stamped in the future by another device's clock is stored, and the changes made after it, before and after a restart, still arrive
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "On my way" from the Mac to "+15551234567", which is in the cloud copy with readAt null
    And "+15551234567" texted the owner "Running late", which is in the cloud copy with readAt null
    When Messages records "On my way" read by "+15551234567", with a read time stamped 2 days ahead of the Mac's clock
    Then within 5 seconds "On my way" in the cloud copy has readAt that stamped time, to the millisecond, and a new updatedAt
    When Messages records "Running late" read by the owner on the Mac
    Then within 5 seconds "Running late" has readAt the row's read time to the millisecond and a new updatedAt
    When the app is restarted
    And, once the menu shows "Linked" again, "+15551234567" edits "Running late" to "Running later"
    Then within 5 seconds "Running late" in the cloud copy has text "Running later", editedAt the row's edit time and a new updatedAt
    And "On my way" still has readAt the stamped time and the same updatedAt as after its read time arrived
    And the cloud copy holds exactly 2 messages

  @TS015 @edgePath @status_pending
  Scenario: Delivered and read times that later read as unset in Messages are never cleared, while an edit to the same text still arrives and the chat is not rewritten
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the owner sent "On my way" from the Mac to "+15551234567", which Messages recorded delivered and read, and which is in the cloud copy with those times
    And the test notes "On my way" and the chat in the cloud copy as they are now
    When Messages sets "On my way"'s delivered and read times back to unset
    And the owner edits "On my way" to "On my way, 5 min" from the Mac
    Then within 5 seconds "On my way" in the cloud copy has text "On my way, 5 min", editedAt the row's edit time and a new updatedAt
    And its deliveredAt and readAt are the times the test noted
    When the app is restarted
    Then 10 seconds after the menu shows "Linked" again, "On my way" still has text "On my way, 5 min", the deliveredAt and readAt the test noted, and the same updatedAt as after its edit
    And the chat in the cloud copy is exactly as the test noted it, its lastMessageAt and syncedAt included
    And the cloud copy holds exactly 1 message

  #---------------------------------------------------------------------------
  # TSM004: Catching Up on Changes After a Pause
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_done
  Scenario Outline: Edits, tapbacks and receipts that pile up while <pause> all reach their stored messages once <resume>, with no new message documents but the new texts
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Older note", sent 3 hours ago, which is in the cloud copy with readAt null
    And the owner sent "Plans for Saturday" from the owner's iPhone, which is in the cloud copy
    And "+15551234567" texted the owner "Before the pause", which is in the cloud copy
    And the owner edited "Plans for Saturday" to "Plans for Sunday", which is in the cloud copy with that text
    When <pause>
    And these happen in order:
      | who            | does                                                                                                   |
      | +15551234567   | edits "Before the pause" to "Before the pause, edited"                                                 |
      | Messages       | records "Plans for Saturday" delivered and read                                                        |
      | Messages       | records "Older note" read, with a read time stamped 2 hours before the edit of "Plans for Saturday"    |
      | +15551234567   | loves "Plans for Saturday" with a tapback                                                              |
      | +15551234567   | texts the owner "New while paused"                                                                     |
      | +15551234567   | edits "New while paused" to "New while paused, edited"                                                 |
      | Messages       | records "New while paused" read by the owner                                                           |
    And <resume>
    Then within 15 seconds the cloud copy holds:
      | message            | text                     | changes                                                                                 |
      | Before the pause   | Before the pause, edited | editedAt the row's edit time, and a new updatedAt                                       |
      | Plans for Saturday | Plans for Sunday         | deliveredAt and readAt the row's times, reactions exactly the love, and a new updatedAt |
      | Older note         | Older note               | readAt the stamped read time, and a new updatedAt                                       |
      | New while paused   | New while paused, edited | editedAt and readAt the row's times, stored once under its Messages ID                  |
    And the cloud copy holds exactly 4 messages, and none of them is the tapback
    When "+15551234567" texts the owner "After the pause"
    Then within 5 seconds the cloud copy holds "After the pause", and the cloud copy holds exactly 5 messages

    Examples:
      | pause                                | resume                                   |
      | the app's main process is stopped    | the app's main process is started again  |
      | the Mac sleeps                       | the Mac wakes                            |

  @TS016 @edgePath @status_pending
  Scenario Outline: On the first start with <file>, the changes of the 24 hours before chat.db's newest change reach their stored messages, and nothing older is resent
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Stale note", sent 3 days ago, which is in the cloud copy with readAt null
    And "+15551234567" texted the owner "Recent note", sent 4 hours ago, which is in the cloud copy with readAt null
    And the owner sent "Latest" from the Mac, which is in the cloud copy with deliveredAt null
    And the test records every field of "Stale note"
    And the app's main process is stopped
    And the app's watermark file is replaced by <file>
    And Messages records "Latest" delivered, which is now chat.db's newest change time
    And Messages records "Recent note" read by the owner, with a read time stamped 2 hours before "Latest"'s delivered time
    And Messages records "Stale note" read by the owner, with a read time stamped 30 hours before "Latest"'s delivered time
    When the app's main process is started again
    Then within 10 seconds "Latest" in the cloud copy has deliveredAt the row's delivered time and a new updatedAt
    And "Recent note" has readAt the stamped read time and a new updatedAt
    And "Stale note" has every field as recorded, updatedAt included, so its readAt is still null
    And the cloud copy holds exactly 3 messages
    When "+15551234567" edits "Recent note" to "Recent note, edited"
    Then within 5 seconds "Recent note" has text "Recent note, edited", editedAt the row's edit time and a new updatedAt

    Examples:
      | file                                                         |
      | a watermark file from F005, holding a rowid and no change cursor |
      | no watermark file                                            |

  @TS017 @errorPath @status_pending
  Scenario Outline: When sync calls fail partway through a catch-up of read times, every read time arrives after <recovery>, and none is lost or written twice
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner 250 texts, which are all in the cloud copy with readAt null
    And the app's main process is stopped
    And Messages records each of the 250 texts read by the owner, in the order they were written, each read time a second after the one before
    And the bridge will answer the app's first sync call and then answer its sync calls with a server error
    When the app's main process is started again
    Then within 10 seconds the texts the first sync call carried, the earliest-read ones, have readAt their rows' read times, and every other text still has readAt null
    And each of the app's sync calls after the first started with the earliest-read text whose read time is not yet in the cloud copy
    And the app's log records each failed call with the server error, and holds no text
    And the menu still shows "Linked"
    When <recovery>
    Then within 30 seconds every one of the 250 texts has readAt its row's read time, to the millisecond
    And the texts the first sync call carried still have the updatedAt they got from that call
    And the cloud copy holds exactly 250 messages
    When "+15551234567" texts the owner "After the errors"
    Then within 5 seconds the cloud copy holds "After the errors", and the cloud copy holds exactly 251 messages

    Examples:
      | recovery                                                                                                                  |
      | the bridge answers the app's sync calls again                                                                             |
      | the app's main process is stopped, the bridge answers the app's sync calls again, and the app's main process is started again |

  @TS018 @errorPath @status_pending
  Scenario Outline: An edit, receipts and a tapback made while <outage> all reach their stored messages once <recovery>
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before the outage", which is in the cloud copy
    And the owner sent "Plans for Saturday" from the Mac, which is in the cloud copy with deliveredAt null, readAt null and no reactions
    And the test records every field of both messages
    When <outage>
    And "+15551234567" edits "Before the outage" to "Before the outage, edited"
    And Messages records "Plans for Saturday" delivered and read
    And "+15551234567" loves "Plans for Saturday" with a tapback
    Then after 5 seconds both messages still have every field as recorded
    When <recovery>
    Then within 30 seconds "Before the outage" in the cloud copy has text "Before the outage, edited", editedAt the row's edit time and a new updatedAt
    And "Plans for Saturday" has deliveredAt and readAt the row's times, reactions exactly the love from "+15551234567", and a new updatedAt
    And the cloud copy holds exactly 2 messages, and none of them is the tapback
    When "+15551234567" texts the owner "After the outage"
    Then within 5 seconds the cloud copy holds "After the outage", and the cloud copy holds exactly 3 messages

    Examples:
      | outage                     | recovery                 |
      | the bridge stops answering | the bridge answers again |
      | the Mac has no network     | the network returns      |

  #---------------------------------------------------------------------------
  # TSM005: Inline Replies Name the Message They Answer
  #---------------------------------------------------------------------------

  @TS008 @happyPath @status_done
  Scenario: An inline reply is stored with the message it answers, while a plain text after it, linked only to the previous message, names none
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Trailhead at 8?" and then "Bring water", both in the cloud copy
    When the owner replies inline to "Trailhead at 8?" with "Yes, 8 works" from the owner's iPhone
    And "+15551234567" then texts the owner "Great", after it
    Then within 5 seconds the cloud copy holds both new messages, each exactly once
    And "Yes, 8 works" has replyToGuid equal to the Messages ID of "Trailhead at 8?"
    And "Great" has replyToGuid null
    And "Trailhead at 8?" and "Bring water" have replyToGuid null and the same updatedAt as before
    And the cloud copy holds exactly 4 messages

  @TS019 @errorPath @status_pending
  Scenario Outline: An inline reply naming <reference> is stored without the link, counted, and the texts after it still sync
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Trailhead at 8?", which is in the cloud copy
    When "+15551234567" texts the owner "Yes, 8 works" as an inline reply naming <reference>
    And "+15551234567" then texts the owner "Great", after it
    Then within 5 seconds the cloud copy holds both new messages, each exactly once under its Messages ID
    And "Yes, 8 works" has text "Yes, 8 works" and replyToGuid null
    And "Great" has replyToGuid null
    And the app's log holds a line counting 1 reply stored without the message it answers, with its ROWID
    And neither the app's log nor the bridge's log contains any part of the sentinel
    And the cloud copy holds exactly 3 messages

    Examples:
      | reference                                                  |
      | a Messages ID that contains "/", made of a sentinel        |
      | a Messages ID of 1,501 characters, made of a sentinel      |

  @TS020 @edgePath @status_pending
  Scenario: On an older macOS's Messages database, texts, a reply, a tapback and a receipt still sync, with no reply links, edit times or unsend times
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database is an older macOS's, holding a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    When "+15551234567" texts the owner "Trailhead at 8?"
    And the owner then texts "Yes, 8 works" from the owner's iPhone, after it
    And "+15551234567" loves "Yes, 8 works" with a tapback
    And Messages records "Yes, 8 works" delivered
    Then within 5 seconds the cloud copy holds "Trailhead at 8?" and "Yes, 8 works", each exactly once under its Messages ID
    And both have replyToGuid null, editedAt null and retractedAt null
    And "Yes, 8 works" has reactions holding exactly the love from "+15551234567", and deliveredAt the row's delivered time
    And the cloud copy holds exactly 2 messages, and none of them is the tapback
    And the app's log holds no error line
    When "+15551234567" texts the owner "Great"
    Then within 5 seconds the cloud copy holds "Great", and the cloud copy holds exactly 3 messages

  #---------------------------------------------------------------------------
  # TSM006: Keeping Changes Private
  #---------------------------------------------------------------------------

  @TS009 @happyPath @status_done
  Scenario: Syncing an edit, an emoji tapback and a receipt leaves no text, emoji, handle or Messages ID in either log, answers with counts only, and the owner's own session still can't read the cloud copy
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with a sentinel email address
    And the app is linked as the owner
    And the sentinel email address texted the owner a sentinel text, which is in the cloud copy
    And the owner sent a second sentinel text from the owner's iPhone, which is in the cloud copy
    When the sentinel email address edits its text to a new sentinel text
    And the sentinel email address reacts to the owner's text with an emoji tapback whose emoji is a sentinel emoji sequence
    And Messages records the owner's text read
    Then within 5 seconds the cloud copy holds the edit, the emoji tapback and the read time on their messages
    And the app's log holds, for the calls that carried them, lines counting, in total, 2 updates, 1 reaction and 0 dropped, with their ROWID ranges, each logged once
    And the bridge's log holds a line for each of those calls with counts only
    And each answer to those sync calls, as the test stand-in records it, holds only the counts stored, updated, reacted and dropped
    And neither the app's log, the bridge's log nor any recorded answer contains any sentinel text (old or new), the sentinel emoji, the sentinel email address, or either message's or the chat's Messages ID
    And the owner-claim session is denied a read of either message and of the chat, and a query of the messages collection and of the chats collection

  @TS021 @errorPath @status_pending
  Scenario: Against a bridge one API version behind, as an F005 bridge is, the app shows the redeploy status and keeps its changes until the versions match, then sends them all
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Dinner at 6?", which is in the cloud copy with no reactions
    And the test records every field of "Dinner at 6?"
    When the bridge has moved back to an API version one below the app's
    And "+15551234567" edits "Dinner at 6?" to "Dinner at 7?"
    And the owner loves "Dinner at 6?" with a tapback from the Mac
    Then within 5 seconds the menu shows "Needs attention: redeploy the bridge"
    And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's, one below it
    And "Dinner at 6?" still has every field as recorded
    When Messages records "Dinner at 6?" read by the owner on the Mac
    Then the app makes no further sync call within 10 seconds
    When the bridge is back on the app's API version
    And the app's main process is stopped and started again
    Then the menu shows "Linked"
    And within 10 seconds "Dinner at 6?" in the cloud copy has text "Dinner at 7?", editedAt and readAt the row's times, reactions exactly the love from "me", and a new updatedAt
    And the cloud copy holds exactly 1 message, and no tapback is a message

  @TS022 @errorPath @status_pending
  Scenario Outline: A sync call carrying <items> for a stored text, made with <credential>, is refused as not signed in and changes nothing
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected and holds an access token issued for the bridge's MCP address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before", which is in the cloud copy with no reactions
    And the test records every field of "Before" and of its chat
    When the test sends a well-formed sync call carrying <items> for "Before", with <credential>, at the bridge's API version
    Then the answer is not signed in (401)
    And "Before" and its chat have every field as recorded, updatedAt included
    And the bridge's log holds no "sync pushed" line for that call
    And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds

    Examples:
      | items                                                  | credential                                                     |
      | an update of its text to a sentinel text               | Claude Code's access token for the bridge's MCP address        |
      | a love from "+15551234567"                             | Claude Code's access token for the bridge's MCP address        |
      | an update of its text and a love from "+15551234567"   | the access token of an app the owner revoked                   |
      | an update of its text and a love from "+15551234567"   | no access token                                                |

  @TS023 @errorPath @status_pending
  Scenario Outline: A sync call with <problem> is refused as <answer>, changes nothing, and neither the answer nor the bridge's log quotes any of it, while a call of updates alone is applied
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before", which is in the cloud copy with no reactions
    And the test records every field of "Before"
    And the test holds the app's test token for the bridge's public address
    When the test sends, with the app's test token at the bridge's API version, a sync call with <problem>, whose texts, handles, emoji and new Messages IDs are sentinels
    Then the answer is <answer>
    And "Before" has every field as recorded, and the cloud copy holds exactly 1 message
    And the bridge's log holds no "sync pushed" line
    And neither the answer nor the bridge's log contains any part of any sentinel
    And a well-formed sync call carrying only an update of "Before"'s text, sent next with the same token, is applied: "Before" has that text and a new updatedAt

    Examples:
      | problem                                                                                     | answer              |
      | 201 items in all: 100 new messages with their chat, 60 updates of "Before" and 41 reactions on it | a bad request (400) |
      | an update of "Before" that carries nothing but its Messages ID                               | a bad request (400) |
      | an emoji tapback on "Before" whose emoji is 33 characters                                    | a bad request (400) |
      | a body over 1,200 KiB, made of 13 updates of "Before" each with a text of 100,000 characters  | too large (413)     |

  #---------------------------------------------------------------------------
  # TSM007: Changes to Messages Not in the Cloud Copy
  #---------------------------------------------------------------------------

  @TS024 @errorPath @status_pending
  Scenario Outline: A<n> <kind> on a text that was never stored is counted as dropped and creates nothing, while the same change on a stored text in that pass lands, and sync carries on
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And "+15551234567" texted the owner "Before the link" before the app was first linked, so it is not in the cloud copy
    And the app is linked as the owner
    And "+15551234567" texted the owner "Stored", which is in the cloud copy
    When, in one transaction, <change>, so the app's watch sees both changes in one sync pass
    Then within 5 seconds "Stored" in the cloud copy has <result> and a new updatedAt
    And the cloud copy holds no message for "Before the link", and holds exactly 1 message
    And the app's log holds, for the calls that carried them, lines counting, in total, <counted> and 1 dropped, each logged once
    And the answers to those calls, as the test stand-in records them, count 1 dropped in total
    When the app is restarted
    Then 10 seconds after the menu shows "Linked" again, the cloud copy still holds no message for "Before the link", and "Stored" has the same updatedAt as after its change
    When "+15551234567" texts the owner "After the link"
    Then within 5 seconds the cloud copy holds "After the link", and the cloud copy holds exactly 2 messages

    Examples:
      | n | kind      | change                                                                              | result                                                  | counted    |
      | n | edit      | "+15551234567" edits "Before the link" and "Stored", adding " (edited)" to each     | text "Stored (edited)" and editedAt the row's edit time | 1 update   |
      | n | unsend    | "+15551234567" unsends "Before the link" and "Stored", each as this macOS writes it | text null and retractedAt the row's edit time           | 1 update   |
      |   | read time | Messages records "Before the link" and "Stored" read by the owner                   | readAt the row's read time                              | 1 update   |
      |   | tapback   | the owner loves "Before the link" and "Stored", each with a tapback from the Mac    | reactions exactly the love from "me"                    | 1 reaction |

  #---------------------------------------------------------------------------
  # TSM008: A Row the Bridge Would Refuse No Longer Stalls Sync
  #---------------------------------------------------------------------------

  @TS025 @errorPath @status_pending
  Scenario Outline: A text <row> is stored with <stored>, counted with no content, and the next text after it syncs within seconds
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    When <arrival>
    Then within 5 seconds the cloud copy holds that text exactly once under its Messages ID, with <stored>
    And the app's log holds a line counting the <counted>, with its ROWID range
    And neither the app's log nor the bridge's log contains any part of a sentinel
    When "+15551234567" texts the owner "Next" in that text's chat
    Then within 5 seconds the cloud copy holds "Next", and the cloud copy holds exactly 2 messages

    Examples:
      | row                                                  | arrival                                                                                                                               | stored                                                                                                  | counted                    |
      | from a member whose handle is empty                  | a member whose handle is empty texts a new group chat with the owner and "+15551234567"                                              | senderHandle null and senderName null, and its chat stored                                              | 1 handle left out          |
      | from a member whose handle is 321 characters         | a member whose handle is 321 characters, made of a sentinel, texts a new group chat with the owner and "+15551234567"                 | senderHandle null and senderName null, and its chat stored                                              | 1 handle left out          |
      | in a group whose name is 1,001 characters             | "+15551234567" texts a new group chat with the owner and "bob@example.com" whose name is 1,001 characters, made of a sentinel          | its chat's displayName the name's first 1,000 characters                                                | 1 name cut                 |
      | from a sender whose Contacts name is 1,001 characters | "+15551234567", whose Contacts card's name is 1,001 characters, made of a sentinel, texts the owner                                  | senderName the name's first 1,000 characters, and that participant's name in its chat the same 1,000 characters | names it cut               |
      | in a group of 201 participants                        | "+15551234567" texts a new group chat whose 201 members, besides the owner, include "+15551234567"                                | its chat's participants and participantHandles each holding 200 of its 201 members                     | 1 participant left out     |
