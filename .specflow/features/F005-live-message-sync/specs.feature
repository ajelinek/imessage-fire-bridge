# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting), never the
# production project. The app is the emulator build, so its bridge address is the Hosting emulator's.
# "The app is linked as the owner" is F003's link on the emulator suite; "restarting the app" means stopping and
# starting the app's main process in the test, as in F003.
# "The Mac's Messages database" is a fixture chat.db the test builds with node:sqlite, holding only the tables and
# columns the app reads, in a temporary folder the app is pointed at in place of ~/Library/Messages. "The Contacts"
# are a fixture AddressBook source database built the same way and pointed at in place of
# ~/Library/Application Support/AddressBook. No scenario opens the real chat.db or Contacts, and no scenario sends
# a message.
# "<Someone> texts the owner <text>", "<someone> sends <text>" and "the owner sends <text>" mean the test writes that message's row, its chat
# link and any handle and chat rows it needs into the fixture chat.db as Messages would (also touching chat.db-wal),
# with the next ROWID, a new Messages ID, and the current time as its sent time in Apple-epoch nanoseconds. A text
# "sent from the owner's iPhone" is the same row with is_from_me set, as Messages writes it on the Mac. A tapback, a
# group rename, a group photo change or a member joining or leaving is the row Messages writes for it
# (associated_message_type or item_type set); a rename also changes the chat's display name, and a join or leave
# also adds or removes that handle's chat link.
# Text "stored only in the attributed body" has a NULL text column and the attributedBody blob Messages writes:
# the short and medium rows are the iphone plugin's two reference text blobs; the emoji, 200-byte and 70,000-byte
# rows are built by the test in the same form, so they need the two-byte (0x81) and four-byte (0x82) length prefixes.
# "<n> bytes of text" is UTF-8 text of exactly that length that ends in two spaces and starts with one, built by
# the test; "exactly as written" means byte for byte, spaces included.
# "The cloud copy" is the bridge's messages and chats collections on the Firestore emulator, read by the test as an
# administrator. "Within 5 seconds" is timed from the moment the row is written. A field the step does not name is
# not checked by that step. "The time the row was written" is the row's sent time to the millisecond.
# "The Mac sleeps" emits the app's system suspend notice and holds the app's file watch and safety poll, as macOS
# suspends the process; rows written meanwhile wait. "The Mac wakes" releases them and emits the system resume
# notice. In TSM004 the app's 60-second safety poll is lengthened beyond the scenario, so only the wake, the
# relaunch or the file watch can start the catch-up.
# "A test reader watching the cloud copy" is an administrator listener on the messages collection that records the
# order in which documents first appear.
# "The app's log" is the app's own log output for the scenario; "the bridge's log" is the Functions emulator's log
# output for the scenario. "Sentinel" values are unique strings the test generates and then searches for.
# "The owner-claim session" is F003's: a Firebase sign-in with the token the bridge mints for the app's access token.
#
# Interpretations (not blocking): the owner's own messages carry no sender handle and no sender name, since the
# name is looked up from the sender handle. The SMS-to-MMS rule is checked on messages only (TS003); a chat's own
# service is not asserted for SMS groups.
#
# Coverage: Happy Path Only (round 1). A later Balanced pass is expected to add: replays of a call and of a pass
# (exactly one document per Messages ID, updatedAt unchanged, a chat differing only in syncedAt, reactions and
# attachments never cleared), catch-up after the network is down, the bridge is unreachable, a server error, or the
# app was signed out; a failed call sending nothing past it; the 401 refresh-and-retry and a refused refresh; the
# 409 API mismatch; a connector token and a revoked app's token refused by the sync call; an undecodable blob
# falling back to the text column; a row with no chat link yet, and its 2-minute skip; Contacts that can't be read;
# a chat's names refreshing after a Contacts change while older messages keep theirs; Apple-epoch seconds in older
# rows; duplicate Contacts cards; the call's input limits; and a message deleted on the Mac staying in the cloud copy.
#
# Cross-feature note: no F002-F004 scenario changes. API_VERSION moves from 1 to 2, and the earlier scenarios state
# API versions only relative to the bridge's (F003 TS020, F004 TS013/TS014/TS018).
#
# Manual verification on production (not scenarios, never automated against production; on the owner's Mac,
# read-only):
#   - A received text and a sent text each appear in the production messages collection within seconds, with the
#     right text and the sender named.
#   - A text received while the Mac slept arrives after wake.
#   - The app's file watch on ~/Library/Messages fires for chat.db-wal changes under Full Disk Access.

Feature: Live Message Sync

  #---------------------------------------------------------------------------
  # TSM001: New Texts Reach the Cloud Copy as Written
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: A text from Jane and the owner's reply each reach the cloud copy within seconds, filed under their chat with Jane's name
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Contacts hold a card for "Jane Doe" with the phone number "(555) 123-4567"
    And the Mac's Messages database already holds 3 messages in a one-to-one iMessage chat with "+15551234567"
    And the app has never synced with this bridge
    And the app is linked as the owner
    When Jane, from "+15551234567", texts the owner "Dinner at 7?" over iMessage
    Then within 5 seconds the cloud copy holds that message under its Messages ID, with:
      | field         | value                                                       |
      | chatGuid      | the one-to-one chat's ID                                    |
      | rowid         | the row's ROWID                                             |
      | isFromMe      | false                                                       |
      | senderHandle  | +15551234567                                                |
      | senderName    | Jane Doe                                                    |
      | service       | iMessage                                                    |
      | text          | Dinner at 7?                                                |
      | isOtp         | false                                                       |
      | sentAt        | the time the row was written                                |
      | deliveredAt   | null, as the row has no delivered time                      |
      | readAt        | null, as the row has no read time                           |
      | error         | 0                                                           |
      | updatedAt     | the time the bridge stored it                               |
      | schemaVersion | 1                                                           |
    And the cloud copy holds the chat under its chat ID, with:
      | field              | value                                       |
      | service            | iMessage                                    |
      | isGroup            | false                                       |
      | displayName        | Jane Doe                                    |
      | participants       | +15551234567 named "Jane Doe"               |
      | participantHandles | +15551234567                                |
      | lastMessageAt      | the message's sentAt                        |
      | syncedAt           | the time of the bridge's latest sync call   |
      | schemaVersion      | 1                                           |
    And none of the 3 earlier messages is in the cloud copy
    When the owner replies "Sounds good" from the owner's iPhone, 30 seconds later
    Then within 5 seconds the cloud copy holds the reply under its Messages ID, in the same chat, with isFromMe true, senderHandle null, senderName null, text "Sounds good" and isOtp false
    And the chat's lastMessageAt is now the reply's sentAt, and its participants are still only Jane
    And the cloud copy holds exactly 2 messages and 1 chat
    And the menu still shows "Linked"

  @TS002 @happyPath @status_done
  Scenario Outline: A text <form> reaches the cloud copy exactly as written
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    When "+15551234567" texts the owner a message <stored>
    Then within 5 seconds the cloud copy holds that message with text <text>
    And it holds no attachment fields

    Examples:
      | form                                         | stored                                                                      | text                         |
      | in the plain text column                     | with "Running late, 10 min " in the text column                              | "Running late, 10 min "      |
      | stored only in the attributed body, short    | stored only in the attributed body, short                                   | the short blob's text        |
      | stored only in the attributed body, medium   | stored only in the attributed body, medium                                  | the medium blob's text       |
      | with emoji                                   | stored only in the attributed body, with emoji                              | the emoji blob's text        |
      | longer than 127 bytes                        | of 200 bytes of text, stored only in the attributed body                    | all 200 bytes                |
      | longer than 65,535 bytes                     | of 70,000 bytes of text, stored only in the attributed body                 | all 70,000 bytes             |
      | that is only a photo                         | whose only content is a photo, with only the attachment placeholder as text | null                         |

  @TS003 @happyPath @status_done
  Scenario Outline: A <message> in <chat> is stored with the service "<service>"
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds <chat> with "+15551234567"
    And the app is linked as the owner
    When "+15551234567" sends the owner a <message> in that chat
    Then within 5 seconds the cloud copy holds that message with service "<service>"
    And its chat in the cloud copy has isGroup <group>

    Examples:
      | chat                                                 | message                 | service  | group |
      | a one-to-one iMessage chat                           | text                    | iMessage | false |
      | a one-to-one RCS chat                                | text                    | RCS      | false |
      | a one-to-one SMS chat                                | text                    | SMS      | false |
      | a one-to-one SMS chat                                | photo with no text      | MMS      | false |
      | an unnamed SMS group chat that also has +15550001111 | text                    | MMS      | true  |

  #---------------------------------------------------------------------------
  # TSM002: Group Chats and People's Names
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_pending
  Scenario: A group chat lists each person by their Contacts name, and its renames, photo changes and tapbacks add no messages
    Given the bridge is running on the emulator suite behind its public address
    And the Contacts hold a card for "Jane Doe" with the phone number "(555) 123-4567"
    And the Contacts hold a card for "Bob Smith" with the email "Bob@Example.com"
    And the Contacts hold a card with no first or last name, for the organization "Acme Dental", with the phone number "+1 555-987-6543"
    And the Mac's Messages database holds an iMessage group chat named "Hiking Crew" with "+15551234567", "bob@example.com", "+15559876543" and "+15550001111"
    And the app is linked as the owner
    When, in "Hiking Crew", these happen in order:
      | who          | does                                     |
      | Bob          | texts "Trailhead at 8?"                  |
      | Jane         | loves Bob's message with a tapback       |
      | Jane         | changes the group photo                  |
      | Bob          | adds +15550002222 to the group           |
      | +15550002222 | leaves the group                         |
      | Bob          | renames the group "Trail Crew"           |
      | +15550001111 | texts "I'll bring snacks"                |
      | Jane         | texts "See you there"                    |
    Then within 5 seconds of Jane's text the cloud copy holds exactly 3 messages for that chat, all with isOtp false:
      | text              | senderHandle    | senderName |
      | Trailhead at 8?   | bob@example.com | Bob Smith  |
      | I'll bring snacks | +15550001111    | null       |
      | See you there     | +15551234567    | Jane Doe   |
    And no message in the cloud copy is the tapback, the photo change, the member joining, the member leaving or the rename
    And the chat in the cloud copy has isGroup true, displayName "Trail Crew" and lastMessageAt equal to Jane's text's sentAt
    And its participants, in any order, are:
      | handle          | name        |
      | +15551234567    | Jane Doe    |
      | bob@example.com | Bob Smith   |
      | +15559876543    | Acme Dental |
      | +15550001111    | null        |
    And its participantHandles hold exactly those 4 handles

  #---------------------------------------------------------------------------
  # TSM003: Flagging One-Time Codes
  #---------------------------------------------------------------------------

  @TS005 @happyPath @status_pending
  Scenario Outline: A text from <sender> reading "<text>" syncs whole with isOtp <flagged>
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When <sender> sends the text "<text>" over <service>
    Then within 5 seconds the cloud copy holds that message with text "<text>" and isOtp <flagged>

    Examples:
      | sender                         | text                                               | service  | flagged |
      | the short code 32665           | Reply YES to confirm your appointment              | SMS      | true    |
      | the alphanumeric sender GOOGLE | Your account settings were updated                 | SMS      | true    |
      | +15551234567                   | Your verification code is 482913                   | SMS      | true    |
      | +15551234567                   | G-482913 is your sign-in code                      | SMS      | true    |
      | +15551234567                   | Login PIN: 482 913                                 | iMessage | true    |
      | the owner (to +15551234567)    | My 2FA passcode is 4821                            | iMessage | true    |
      | +15551234567                   | See you at 1230 on Friday                          | iMessage | false   |
      | +15551234567                   | The code word is pineapple                         | iMessage | false   |

  #---------------------------------------------------------------------------
  # TSM004: Catching Up After a Pause
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_pending
  Scenario Outline: Texts that arrive while <pause> all reach the cloud copy in order once <resume>, with no gap and no duplicate
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" and an iMessage group chat named "Hiking Crew"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before the pause", which is in the cloud copy
    And a test reader is watching the cloud copy
    When <pause>
    And 450 texts arrive across both chats, alternating between them, including tapbacks on some of them
    And <resume>
    Then within 15 seconds the cloud copy holds every one of the 450 texts, each exactly once under its Messages ID, and none of the tapbacks
    And the test reader never saw a text appear before every earlier-written text was present
    And "Before the pause" is still stored exactly once, with the same updatedAt as before the pause
    And each chat's lastMessageAt is the sentAt of its own newest text
    When "+15551234567" texts the owner "After the pause"
    Then within 5 seconds the cloud copy holds "After the pause", and the cloud copy holds exactly 452 messages
    And the bridge's log shows each sync call carried at most 200 messages

    Examples:
      | pause                         | resume                     |
      | the Mac sleeps                | the Mac wakes              |
      | the app's main process is stopped | the app's main process is started again |

  #---------------------------------------------------------------------------
  # TSM005: Keeping Message Content Private
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_pending
  Scenario: Syncing leaves no text, handle, name or Messages ID in either log, and the owner's own session still can't read the cloud copy
    Given the bridge is running on the emulator suite behind its public address
    And the Contacts hold a card whose first and last names are sentinels, with a sentinel email address
    And the Mac's Messages database holds an iMessage group chat whose name is a sentinel, with that sentinel email address and a sentinel phone number
    And the app is linked as the owner
    When the test writes, in one transaction, a sentinel text from the sentinel email address and then a sentinel text stored only in the attributed body from the sentinel phone number, so the app's watch sees both rows in one sync pass
    Then within 5 seconds the cloud copy holds both messages, with the sentinel texts and the sentinel names
    And the app's log holds a line for the sync pass with its message count, ROWID range and duration
    And the bridge's log holds a line reading "sync pushed: messages=2 chats=1 client=<the app's client id>"
    And neither the app's log nor the bridge's log contains any sentinel text, handle, name, group name, or either message's or the chat's Messages ID
    And the owner-claim session is denied a read of either message and a read of the chat
    And the owner-claim session is denied a query of the messages collection and of the chats collection
