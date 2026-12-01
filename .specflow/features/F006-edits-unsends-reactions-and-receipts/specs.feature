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
# Interpretations (not blocking): an edit recomputes isOtp from the new text, so an edit that removes a code turns it
# false (overview, Resolved Assumptions). A tapback on one part of a multi-part message ("p:1/…") is stored on the
# message as a whole. The bridge's log line format is not pinned here beyond holding counts only, so F005's TS007
# line ("sync pushed: messages=… chats=… client=…") keeps holding for calls that carry only new messages.
#
# Coverage: Happy Path Only (round 1). Left for the Balanced round: a change, receipt or tapback whose target was
# never stored (dropped, counted, watermark passes it), a replayed chunk of an add then a removal and a removal that
# matches nothing (no write, updatedAt still), the first run with no saved change cursor (F005's watermark file), a
# receipt stamped in the future, a receipt that later reads as unset, a failed call partway through a change catch-up
# and the bridge being down, the rows the bridge would refuse (empty handle, a 1,001-character name, 201
# participants) syncing without stalling (Q1), an app on API version 3 against an F005 bridge, and a connector token
# refused for a call carrying updates or reactions.
#
# Cross-feature note: no F002-F005 scenario changes. Tapbacks still never become messages (F005 TS004, TS006 hold);
# from F006 they also appear in their target's reactions, which those scenarios do not check.
#
# Manual verification on production (not scenarios, never automated against production; on the owner's Mac,
# read-only): an edit, an unsend, a tapback and a read receipt on a test conversation each show up on the production
# document within seconds.

Feature: Edits, Unsends, Reactions and Receipts

  #---------------------------------------------------------------------------
  # TSM001: Edits and Unsends Reach the Stored Message
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_pending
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

  @TS002 @happyPath @status_pending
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

  @TS003 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM002: Tapbacks Show on the Message They React To
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_pending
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

  @TS005 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM003: Delivered and Read Times Reach the Stored Message
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM004: Catching Up on Changes After a Pause
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM005: Inline Replies Name the Message They Answer
  #---------------------------------------------------------------------------

  @TS008 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM006: Keeping Changes Private
  #---------------------------------------------------------------------------

  @TS009 @happyPath @status_pending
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
