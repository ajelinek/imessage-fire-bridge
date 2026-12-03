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
# the test; "exactly as written" means byte for byte, spaces included. "<n> characters" counts UTF-16 code units, as
# JavaScript counts a string's length.
# A message "whose only content is a photo, as Messages writes one" (TS002) and a "photo with no text" (TS003) are
# written as Messages writes a photo: only the attachment placeholder (U+FFFC) as its text, with
# cache_has_attachments set to 1.
# "The malformed reference blob" and "the tiny non-text reference blob" are the iphone plugin's reference
# attributedBody blobs of those kinds (tests/test_server.py).
# A text "with its times written in Apple-epoch seconds" has its date, date_delivered and date_read columns in
# seconds from 2001-01-01, as older rows hold them; otherwise times are Apple-epoch nanoseconds.
# A text "written with no chat link yet" is its message row without its chat_message_join row; "Messages adds its
# chat link" writes that row. "The app's wait for a chat link" is its 2 minutes, shortened to 10 seconds for TS022.
# "The Contacts can't be read" replaces the fixture AddressBook source database with a file that is not a SQLite
# database, as the app sees Contacts it has no access to; "the Contacts can be read again" puts the database back.
# A card "renamed" or "deleted" in the Contacts is changed in the fixture AddressBook database.
# "The cloud copy" is the bridge's messages and chats collections on the Firestore emulator, read by the test as an
# administrator. "Within 5 seconds" is timed from the moment the row is written. "About N seconds" is no sooner
# than N seconds and within N+2 seconds (the debounce plus the call's time). A field the step does not name is
# not checked by that step. "The time the row was written" is the row's sent time to the millisecond.
# "The Mac sleeps" emits the app's system suspend notice and holds the app's file watch and safety poll, as macOS
# suspends the process; rows written meanwhile wait. "The Mac wakes" releases them and emits the system resume
# notice. In TSM004 the app's 60-second safety poll is lengthened beyond the scenario, so in TS006 only the wake,
# the relaunch or the file watch can start the catch-up, and elsewhere only those, becoming Linked or a retry.
# "A test reader watching the cloud copy" is an administrator listener on the messages collection that records the
# order in which documents first appear.
# "The app's log" is the app's own log output for the scenario; "the bridge's log" is the Functions emulator's log
# output for the scenario. "Sentinel" values are unique strings the test generates and then searches for.
# "The owner-claim session" is F003's: a Firebase sign-in with the token the bridge mints for the app's access token.
#
# Failing sync calls (TSM004, TSM006) and TS021's recorded call go through the test stand-in in front of the Hosting emulator, as in F004, and
# apply only to the app's sync calls (/trpc): every other bridge call keeps reaching the bridge. "The bridge answers
# the app's sync calls with a server error" answers them with a server error (5xx); "the bridge holds the app's sync
# calls" accepts them and never answers or forwards them; "the bridge has moved to an API version one above the
# app's" answers them as the bridge on that version would (incompatible API version, naming its own version); "the
# bridge's next answer to the app's sync call is a sign-in failure for an expired access token" is given once,
# without reaching the bridge. The matching "... again" or "back on the app's API version" step ends each. "The Mac
# has no network" and "the bridge stops answering" are F003's stand-ins and cover every call. "The app's sync calls"
# are read from the stand-in's record of each sync call the app made or tried: when, its body (the bytes as sent) and
# size in bytes, and the ROWIDs of the messages it carried; TS021 resends a recorded body. "The sync call timeout" is the app's 60 seconds, shortened to 5 seconds for TS020.
# The safety poll is lengthened in TSM006 and TSM007 too, as in TSM004; the retry backoff (5 seconds, doubling) is
# not shortened.
# "The test sends a sync call" (TS015, TS016) is a tRPC sync.pushMessages call the test sends straight to the
# bridge's public address with the credential and API version the step names. "A well-formed sync call" carries one
# message and its chat as the app would build them. "Claude Code" is a test MCP client connected through the F002
# sign-in, as in F004. "The access token of an app the owner revoked" is an access token for the bridge's public
# address, minted for the test with the emulator bridge's signing key for a registration that has since been revoked,
# with a lifetime longer than the scenario. "The app's test token" is the same kind of token for the app's own
# registration (the emulator access token lasts only 5 seconds): minted for the test with the emulator bridge's
# signing key, with a lifetime longer than the scenario, and used for every call the test sends as the app (TS015,
# TS016, TS021). "Contains no part of a sentinel" means no run of 8 or more of its
# characters.
#
# Interpretations (not blocking): the owner's own messages carry no sender handle and no sender name, since the
# name is looked up from the sender handle. The SMS-to-MMS rule is checked on messages only (TS003); a chat's own
# service is not asserted for SMS groups.
# Round 2: F005 adds no menu status for sync (overview, Out of Scope "Menu changes"), so a sync call failing with a
# server error, no answer or a timeout leaves the menu as F003's link has it (TS017 asserts "Linked"); only a 409
# (F003's API-mismatch status) and a refused session refresh (F003's "Signed out") change it. Sync stops while the
# menu is not Linked (overview), and the menu may leave Linked before the first sync attempt, so no scenario asserts
# that an attempt was made or how many. TS011 follows the overview's "when Contacts can't be read" criterion (round-1 advisory 3). TS011 does not
# assert a group renamed during the outage; the overview has its displayName still come from chat.db. A text longer
# than the bridge's 100,000-character limit is stored with text null (TS008), as a malformed blob's is, so it never
# stalls sync.
#
# Coverage: Balanced (round 2). Round 1 (TS001-TS007) covered the happy paths. Round 2 adds the decoder fallback and
# malformed blobs, the text-length limit, Apple-epoch seconds, Contacts changes and unreadable Contacts, catch-up
# after the network is down, the bridge is unreachable or the app was signed out, a large backlog of long texts in
# calls within the size limit, server errors retried with backoff from the first unstored text, the 401 renewal, the
# 409 API mismatch, a hung call's timeout, replays of a call and of a pass (with a message deleted on the Mac), a row
# with no chat link yet and its 2-minute skip, refused credentials, and the call's input limits and malformed body.
# Left for a Comprehensive pass: duplicate Contacts cards, the backoff's 5-minute cap, a row skipped for an unknown
# service, and a row linked only after its 2-minute skip.
# Round 2 also corrects TS002's photo-only row (written with cache_has_attachments set, as Messages writes a photo);
# its expected outcome is unchanged.
#
# Cross-feature note: no F002-F004 scenario changes, in round 1 or round 2. API_VERSION moves from 1 to 2, and the
# earlier scenarios state API versions only relative to the bridge's (F003 TS020, F004 TS013/TS014/TS018).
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
    And the 3 earlier messages are in the cloud copy too, stored by the first-run history load (F007)
    When the owner replies "Sounds good" from the owner's iPhone, 30 seconds later
    Then within 5 seconds the cloud copy holds the reply under its Messages ID, in the same chat, with isFromMe true, senderHandle null, senderName null, text "Sounds good" and isOtp false
    And the chat's lastMessageAt is now the reply's sentAt, and its participants are still only Jane
    And the cloud copy holds exactly 5 messages (the 3 earlier ones, "Dinner at 7?" and the reply) and 1 chat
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
      | that is only a photo                         | whose only content is a photo, as Messages writes one                       | null                         |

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

  @TS008 @edgePath @status_done
  Scenario Outline: A text <form> is stored with text <text>, and the text after it still syncs
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    When "+15551234567" texts the owner a message <stored>
    And "+15551234567" then texts the owner "Next one"
    Then within 5 seconds the cloud copy holds both messages in that chat, each exactly once
    And the first message has text <text>
    And "Next one" has text "Next one"
    And the app's log holds <logged>, and no text from either message

    Examples:
      | form                                                  | stored                                                                                                       | text                       | logged                                                                      |
      | whose attributed body can't be decoded                 | with "Fallback text" in the text column and the malformed reference blob as its attributed body              | "Fallback text"            | no line counting a message stored without its text                         |
      | with a malformed attributed body and no text column    | with a NULL text column and the malformed reference blob as its attributed body                              | null                       | a line counting 1 message stored without its text, with its ROWID          |
      | whose attributed body holds no text                    | with a NULL text column and the tiny non-text reference blob as its attributed body                          | null                       | a line counting 1 message stored without its text, with its ROWID          |
      | at the bridge's 100,000-character limit                | of exactly 100,000 characters in the text column                                                             | all 100,000 characters     | no line counting a message stored without its text                         |
      | longer than the bridge's 100,000-character limit       | of 100,001 characters in the text column                                                                     | null                       | a line counting 1 message stored without its text, with its ROWID          |

  @TS009 @edgePath @status_done
  Scenario Outline: A text whose times are written in Apple-epoch <unit> is stored with the right sent, delivered and read times
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    When the owner sends "Times check" to "+15551234567" from the owner's iPhone, with its times written in Apple-epoch <unit>: sent 3 minutes ago, delivered 2 minutes ago and read 1 minute ago
    Then within 5 seconds the cloud copy holds "Times check" with sentAt 3 minutes ago, deliveredAt 2 minutes ago and readAt 1 minute ago, each to the <precision>
    And the chat's lastMessageAt is that sentAt

    Examples:
      | unit        | precision   |
      | nanoseconds | millisecond |
      | seconds     | second      |

  #---------------------------------------------------------------------------
  # TSM002: Group Chats and People's Names
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_done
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

  @TS010 @edgePath @status_done
  Scenario: After a Contacts change, each chat's names update with its next message, while earlier messages keep the names they were stored with
    Given the bridge is running on the emulator suite behind its public address
    And the Contacts hold a card for "Jane Doe" with the phone number "(555) 123-4567"
    And the Contacts hold a card for "Bob Smith" with the email "bob@example.com"
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" and an iMessage group chat named "Hiking Crew" with "+15551234567" and "bob@example.com"
    And the app is linked as the owner
    And Jane texted "Trailhead at 8?" in "Hiking Crew" and "Hi" in the one-to-one chat, both in the cloud copy with senderName "Jane Doe"
    When Jane's card is renamed "Jane Smith" and Bob's card is deleted in the Contacts
    And Bob texts "Running late" in "Hiking Crew"
    Then within 5 seconds the cloud copy holds "Running late" with senderHandle "bob@example.com" and senderName null
    And "Hiking Crew"'s participants are now "+15551234567" named "Jane Smith" and "bob@example.com" named null, and its displayName is still "Hiking Crew"
    And "Trailhead at 8?" still has senderName "Jane Doe" and the same updatedAt as before the change
    And the one-to-one chat still has displayName "Jane Doe", as none of its messages has synced since the change
    When Jane texts the owner "Got it" in the one-to-one chat
    Then within 5 seconds the cloud copy holds "Got it" with senderName "Jane Smith"
    And the one-to-one chat now has displayName "Jane Smith" and participants "+15551234567" named "Jane Smith"
    And "Hi" still has senderName "Jane Doe"

  @TS011 @errorPath @status_done
  Scenario: While the Contacts can't be read, texts still sync and each chat keeps the names already stored for it
    Given the bridge is running on the emulator suite behind its public address
    And the Contacts hold a card for "Jane Doe" with the phone number "(555) 123-4567"
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567" and an iMessage group chat named "Hiking Crew" with "+15551234567" and "+15550001111"
    And the app is linked as the owner
    And Jane texted the owner "Before" in the one-to-one chat and "Group before" in "Hiking Crew", both in the cloud copy with senderName "Jane Doe"
    When the Contacts can't be read
    And Jane texts the owner "During" in the one-to-one chat
    And Jane texts "Group during" in "Hiking Crew"
    And "+15559990000" texts the owner "Hello from a new number" in a new one-to-one iMessage chat
    Then within 5 seconds the cloud copy holds "During", "Group during" and "Hello from a new number", each with senderName null
    And the one-to-one chat with Jane still has displayName "Jane Doe" and participants "+15551234567" named "Jane Doe"
    And "Hiking Crew"'s participants are still "+15551234567" named "Jane Doe" and "+15550001111" named null
    And the new chat has displayName null and participants "+15559990000" named null
    And each of the three chats has lastMessageAt equal to its newest text's sentAt
    And the menu still shows "Linked"
    When the Contacts can be read again
    And Jane texts the owner "After" in the one-to-one chat
    Then within 5 seconds the cloud copy holds "After" with senderName "Jane Doe"
    And "During" still has senderName null

  #---------------------------------------------------------------------------
  # TSM003: Flagging One-Time Codes
  #---------------------------------------------------------------------------

  @TS005 @happyPath @status_done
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

  @TS006 @happyPath @status_done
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

  @TS012 @errorPath @status_done
  Scenario Outline: Texts that arrive while <outage> all reach the cloud copy in order once <recovery>, with no gap and no duplicate
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before the outage", which is in the cloud copy
    And a test reader is watching the cloud copy
    When <outage>
    And 50 texts arrive in that chat
    Then after 5 seconds none of the 50 texts is in the cloud copy
    When <recovery>
    Then within 30 seconds the cloud copy holds every one of the 50 texts, each exactly once under its Messages ID
    And the test reader never saw a text appear before every earlier-written text was present
    And "Before the outage" is still stored exactly once, with the same updatedAt as before the outage
    When "+15551234567" texts the owner "After the outage"
    Then within 5 seconds the cloud copy holds "After the outage", and the cloud copy holds exactly 52 messages

    Examples:
      | outage                     | recovery                 |
      | the Mac has no network     | the network returns      |
      | the bridge stops answering | the bridge answers again |

  @TS013 @edgePath @status_done
  Scenario: A backlog of 200 texts of 70,000 bytes each reaches the cloud copy whole, in calls that each stay within the size limit
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And a test reader is watching the cloud copy
    When the app's main process is stopped
    And 200 texts of 70,000 bytes of text each arrive in that chat, then 20 short texts
    And the app's main process is started again
    Then within 60 seconds the cloud copy holds all 220 texts, each exactly once under its Messages ID
    And each of the 200 long texts has all 70,000 bytes, exactly as written
    And the test reader never saw a text appear before every earlier-written text was present
    And every one of the app's sync calls had a body of at most 1 MiB (1,048,576 bytes), carried at most 200 messages and was answered with a success

  @TS014 @errorPath @status_done
  Scenario: When the bridge ends the app's sign-in, texts wait while it is signed out and all arrive once the owner signs in again
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before the sign-out", which is in the cloud copy
    And a test reader is watching the cloud copy
    When the app's registration is revoked at the bridge
    And "+15551234567" texts the owner "Sent at the revoke"
    Then within one access-token lifetime the menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…"
    And the Keychain no longer holds the app's tokens
    When 20 more texts arrive in that chat
    Then after 10 seconds none of the 21 texts written since the revoke is in the cloud copy
    And the app has made no sync call since the menu showed "Signed out"
    When the owner chooses "Sign In…" from the menu and signs in with their Google account
    Then the menu shows "Linked"
    And within 15 seconds the cloud copy holds all 21 texts written since the revoke, each exactly once under its Messages ID
    And the test reader never saw a text appear before every earlier-written text was present
    And "Before the sign-out" is still stored exactly once, with the same updatedAt as before the revoke

  #---------------------------------------------------------------------------
  # TSM005: Keeping Message Content Private
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_done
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

  @TS015 @errorPath @status_done
  Scenario Outline: A sync call made with <credential> is refused as <answer> and writes nothing, while the app keeps syncing
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected and holds an access token issued for the bridge's MCP address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before", which is in the cloud copy
    When the test sends a well-formed sync call of a new message in a new chat, with <credential>
    Then the answer is <answer>
    And the cloud copy holds only "Before" and its chat, both unchanged
    And the bridge's log holds no "sync pushed" line for that call
    And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds

    Examples:
      | credential                                                                                   | answer                                                                     |
      | no access token, at the bridge's API version                                                 | not signed in (401)                                                        |
      | Claude Code's access token for the bridge's MCP address, at the bridge's API version         | not signed in (401)                                                        |
      | the access token of an app the owner revoked, at the bridge's API version                    | not signed in (401)                                                        |
      | the app's test token, at an API version one above the bridge's                               | an API mismatch (409 incompatible_api_version) naming the bridge's version |
      | the app's test token, at an API version one below the bridge's                               | an API mismatch (409 incompatible_api_version) naming the bridge's version |
      | the app's test token, with an API version that is not a whole number                         | a bad request (400 invalid_request)                                        |

  @TS016 @errorPath @status_done
  Scenario Outline: A sync call with <problem> is refused as <answer>, writes nothing, and neither the answer nor the bridge's log quotes any of it
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the app is linked as the owner
    And the test holds the app's test token for the bridge's public address
    When the test sends, with the app's test token at the bridge's API version, a sync call with <problem>, whose texts, handles, names and Messages IDs are sentinels
    Then the answer is <answer>
    And the cloud copy holds no messages and no chats
    And the bridge's log holds no "sync pushed" line
    And neither the answer nor the bridge's log contains any part of any sentinel
    And a well-formed sync call of one message whose text is exactly 100,000 characters, sent next with the same token, is stored with all 100,000 characters

    Examples:
      | problem                                                                                  | answer                    |
      | 201 messages                                                                             | a bad request (400)       |
      | no messages                                                                              | a bad request (400)       |
      | a text of 100,001 characters                                                             | a bad request (400)       |
      | a message on the service "Fax"                                                           | a bad request (400)       |
      | a Messages ID that contains "/"                                                          | a bad request (400)       |
      | a body that is not valid JSON, cut off in the middle of a sentinel text                  | a bad request (400)       |
      | a body over 1,200 KiB, made of 13 messages of 100,000 characters each and otherwise valid | too large (413)           |

  #---------------------------------------------------------------------------
  # TSM006: When a Sync Call Fails
  #---------------------------------------------------------------------------

  @TS017 @errorPath @status_done
  Scenario: Sync calls that fail with a server error partway through a backlog are retried with growing gaps from the first unstored text, and nothing is lost or stored twice
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And a test reader is watching the cloud copy
    And the app's main process is stopped
    And 450 texts arrive in that chat
    And the bridge will answer the app's first sync call and then answer its sync calls with a server error
    When the app's main process is started again
    Then within 10 seconds the cloud copy holds exactly the texts the first sync call carried, the earliest-written ones
    And the app tried again about 5 seconds after its first failed call, then about 10 seconds after its second
    And each of the app's sync calls after the first started with the earliest-written text not yet in the cloud copy
    And the app's log records each failed call with its ROWID range and the server error, and holds no text
    And the menu still shows "Linked"
    When the bridge answers the app's sync calls again
    And "+15551234567" texts the owner "After the errors", before the app's next retry comes due
    Then within 10 seconds the cloud copy holds every one of the 451 texts, each exactly once under its Messages ID
    And the test reader never saw a text appear before every earlier-written text was present

  @TS018 @errorPath @status_done
  Scenario: A sync call refused because the app's session expired is made again after a silent session renewal, and the text is stored once
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And the bridge's next answer to the app's sync call is a sign-in failure for an expired access token
    When "+15551234567" texts the owner "After the renewal"
    Then within 5 seconds the cloud copy holds "After the renewal", exactly once
    And the Keychain holds a new token pair for the app, and the app made the sync call again with its new access token
    And the menu still shows "Linked"
    And the browser has not been opened

  @TS019 @errorPath @status_done
  Scenario: A sync call refused for another API version holds the app at the API-mismatch status and sends nothing more until the versions match again
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "Before the redeploy", which is in the cloud copy
    And a test reader is watching the cloud copy
    When the bridge has moved to an API version one above the app's
    And "+15551234567" texts the owner "During 1", then "During 2"
    Then within 5 seconds the menu shows "Needs attention: update the app"
    And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's
    And the app's log names the app's API version and the bridge's API version
    And neither text is in the cloud copy
    When "+15551234567" texts the owner "During 3"
    Then the app makes no further sync call within 10 seconds
    When the bridge is back on the app's API version
    And the app's main process is stopped and started again
    Then the menu shows "Linked"
    And within 10 seconds the cloud copy holds "During 1", "During 2" and "During 3", each exactly once
    And the test reader saw them appear in that order
    And "Before the redeploy" is still stored exactly once, with the same updatedAt as before

  @TS020 @errorPath @status_done
  Scenario: A sync call the bridge never answers is given up after the sync call timeout and made again, and every text arrives once the bridge answers
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And a test reader is watching the cloud copy
    And the bridge holds the app's sync calls
    When "+15551234567" texts the owner "Held 1", then "Held 2"
    Then the app gives up its first sync call once the sync call timeout passes, and tries again starting with "Held 1"
    And the app's log records the timed-out call with its ROWID range, and holds no text
    And neither text is in the cloud copy
    When the bridge answers the app's sync calls again
    And "+15551234567" texts the owner "After the hold"
    Then within 10 seconds the cloud copy holds "Held 1", "Held 2" and "After the hold", each exactly once
    And the test reader saw them appear in that order

  #---------------------------------------------------------------------------
  # TSM007: Every Text Stored Once and Never Removed
  #---------------------------------------------------------------------------

  @TS021 @edgePath @status_done
  Scenario Outline: When <replay>, every stored text, including one since deleted on the Mac, stays exactly as it was
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And "+15551234567" texted the owner "One", "Two" and "Three", which are in the cloud copy
    And the test, as an administrator, has added reactions and attachments fields to "Two" in the cloud copy
    And the test has recorded every field of the three messages and of the chat
    And "One" has since been deleted from the Mac's Messages database, with its chat link
    When <replay>
    Then "One", "Two" and "Three" are each still stored exactly once under their Messages IDs, every field as recorded, updatedAt included
    And "Two" still holds its reactions and attachments fields
    And the chat differs from what was recorded only in its syncedAt, which is later
    And the cloud copy holds exactly 3 messages and 1 chat
    When "+15551234567" texts the owner "Four"
    Then within 5 seconds the cloud copy holds "Four", and the cloud copy holds exactly 4 messages, "One" among them

    Examples:
      | replay                                                                                                                                                          |
      | the app's main process is restarted with its watermark set back to before "One", as if it stopped after the bridge stored them but before it saved the watermark |
      | the app's last sync call's body is sent to the bridge again, unchanged, with the app's test token                                                                 |

  @TS022 @edgePath @status_done
  Scenario Outline: A text Messages hasn't filed under a chat yet holds back the texts after it until <resolution>, so nothing arrives out of order
    Given the bridge is running on the emulator suite behind its public address
    And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567"
    And the app is linked as the owner
    And a test reader is watching the cloud copy
    When "+15551234567" texts the owner "Unfiled", written with no chat link yet
    And "+15551234567" texts the owner "Filed"
    Then after 5 seconds neither text is in the cloud copy
    When <resolution>
    Then within 5 seconds the cloud copy holds <stored>
    And <afterwards>

    Examples:
      | resolution                                                               | stored                                       | afterwards                                                                     |
      | Messages adds "Unfiled"'s chat link                                      | "Unfiled" and "Filed", each exactly once     | the test reader saw "Unfiled" appear before "Filed"                            |
      | the app's wait for a chat link passes with no link written for "Unfiled", and "+15551234567" then texts the owner "Later" | "Filed" and "Later", each exactly once, and not "Unfiled" | the app's log holds a line counting 1 skipped row, with its ROWID and no text |
