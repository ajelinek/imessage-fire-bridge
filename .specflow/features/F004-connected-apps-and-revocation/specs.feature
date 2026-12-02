# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting), never the
# production project. The app is the emulator build, so its bridge address is the Hosting emulator's.
# "The owner signs in with their Google account" means a Google sign-in on the Auth emulator for the
# admin-created owner user, driven by a test browser opener that stands in for the real browser.
# "The Keychain" is a dedicated test keychain reached through the same macOS `security` tool the app
# uses in production, never the owner's login keychain.
# "Claude" and "Claude Code" are test MCP clients that connected through the F002 sign-in under those
# names: "Claude" publishes an identity document at its own URL on the emulator's Hosting, as Claude.ai
# does, and "Claude Code" registered itself. "A tool call" is a call to the bridge's identity tool.
# "iMessage Fire Bridge for Mac" is the app's own registration, under the name the app registers with.
# An app "last used <time> ago" or "connected <time> ago" has that time written to its bridge record by the
# test as an administrator before the scenario starts; every later sign-in or refresh records real times.
# Only the record's times are back-dated, never its tokens: the refresh token of an app "last used 31 days ago"
# (TS007) is itself fresh, so it can still be used to refresh.
# The menu's dates and times are formatted for en-US in UTC, and "<the date X was connected>" is that
# short month and day (for example "Nov 3"), with the year when it isn't the current year (for example
# "Nov 3, 2025").
# "The owner opens the menu" builds the menu the tray would show and reads it; "chooses" picks that item.
# The confirmation alert is a test stand-in for the native alert: it records the message, detail, buttons,
# default button and cancel button, and answers with the button the step names.
# "While the revoke is in flight" means the bridge's answer to the revoke is held by a test stand-in in
# front of the Hosting emulator until the step releases it.
# The app's 60-second minimum gap between list fetches is shortened for the test.
# "Within one access-token lifetime" means within the emulator bridge's 5-second access-token lifetime.
# "An access token that has not expired" (TS004, TS005) needs no longer-lived stand-in token: the Given that
# captures it sits immediately before the When that starts the revoke, and the step that checks it runs
# straight after the bridge confirms the revoke, before any other wait, so the token is still inside the
# 5-second lifetime. The test does not pause between those steps.
#
# A failing list or revoke (TS013, TS014) applies only to the app's connected-apps list or revoke calls, through the
# test stand-in in front of the Hosting emulator; every other bridge call, including the app's session refresh and
# its Firebase sign-in exchange, keeps reaching the bridge. "The bridge stops answering" those calls refuses them at
# the connection; "a server error" answers them with a server error (5xx) that is not an OAuth error; "the bridge has moved to an
# API version one above the app's" answers them as the bridge on that version would (incompatible API version,
# naming its own version), as after a redeploy mid-session. The matching "... again" or "back on the app's API
# version" step ends it. "The Mac has no network" and "the network returns" are F003's stand-in.
# "The bridge's next answer to the app's <call> is a sign-in failure for an expired access token" (TS015) is given
# once by that stand-in without reaching the bridge; the app's later calls reach the bridge.
# "The app tried the revoke once", "the app has made no revoke call to the bridge" and "the app asked the bridge
# for the list again" are read from the stand-in's record of the app's bridge calls. "The app's log" is the app's own log.
# A registration "removed from the bridge by the test" or "revoked by an earlier revoke call" (TS016) is changed
# after the menu listed it, so the menu still shows the row.
# An app "registered under the name <name>" (TS009) has that name written to its registration by the test as an
# administrator when the bridge's self-registration would not take it.
# "An app connected before revocation existed" (TS011) has a registration record with no token version, no last-use
# and no last-sign-in time, only its registration time, and holds an access token and a refresh token that carry no
# version, minted for the test with the emulator bridge's signing key. Both are minted with a lifetime longer than
# the scenario, so "still unexpired" holds through the revoke.
# Times of day in rows are the en-US short time in UTC (for example "2:30 PM").
#
# Coverage: Balanced (round 2). Round 1 (TS001-TS006) covered the happy paths. Round 2 adds hidden
# registrations, duplicate and unusual names, cancelling the alert, apps connected before revocation existed, a
# sign-in code issued before a revoke, failed list and revoke calls (offline, unreachable, server error, API
# mismatch), the silent session renewal on an expired-session answer, revoking an app the bridge no longer has or
# has already revoked, the audience checks at the MCP address and the list/revoke calls, and the list/revoke calls'
# bad-request, unknown-id and API-version answers.
# Test retags: the misuse.test.ts row "calls a tool with an access token issued for the bridge's base address"
# (tagged under F002 TS008 today) moves to TS017; the misuse.test.ts stale-code test (a client that revokes itself,
# checking only the refusal) is extended or reworked into TS012 (Claude Code revoked by the app, with the list and
# re-consent steps), not merely retagged.
#
# Edge scenarios: each remaining @edgePath traces to an overview acceptance criterion or Key Constraint: TS007 to
# list accuracy (the AC on which apps are listed); TS008 to the other-apps-untouched AC, including same-name
# registration and the duplicates rule; TS009 to the display-name rule; TS010 to one alert at a time; TS011 to
# staying compatible with tokens already issued.
#
# Cross-feature note (decided, d20 option D): F004 adds the Connected Apps section to the Linked menu.
# F003 TS008 keeps its text with a one-line amendment ("besides the Connected Apps section (F004)") and
# its test keeps asserting the F003 rows plus the Quit separator; F004 TS001 owns the section. The F003
# TS008 test (packages/daemon/test/menu.test.ts) is adjusted in F004 TSM001 to assert the first two rows
# and the last two items (separator, Quit) rather than fixed indices.
#
# Manual verification on production (not scenarios, never automated against production):
#   - Revoke Claude.ai from the menu: its next tool call fails and its reconnect flow opens the consent page.
#   - Sign Claude.ai in again: its new tokens work and it reappears in the list.
#   - Revoke this Mac from its own menu, then sign in again.
#   - `menu-will-show` fires for a Tray `setContextMenu` menu in Electron 45 (else apply the overview's
#     contingency).
#   - Calling `setContextMenu` while the menu is open does not close or flicker it (else apply the
#     overview's contingency).
#   - A windowless confirmation alert comes to the front after `app.focus({ steal: true })` and takes
#     keyboard focus; Return chooses Revoke and Escape chooses Cancel.
#   - VoiceOver reads the section header, each row with its " — this Mac" or last-used suffix, the submenu
#     items and both alerts.

Feature: Connected Apps and Revocation

  #---------------------------------------------------------------------------
  # TSM001: Seeing Connected Apps in the Menu
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: While the Mac is linked, its menu lists every connected app with its last use, and this Mac last
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude connected 27 days ago and was last used 20 minutes ago
    And Claude Code connected 10 days ago and was last used 30 hours ago
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then the menu reads, in order:
      | line                                           | can be chosen |
      | Linked                                         | no            |
      | Bridge: <the emulator's Hosting host>          | no            |
      | (separator)                                    |               |
      | Cloud copy up to date                          | no            |
      | Rebuild Cloud Copy…                            | yes           |
      | Rebuild Schedule                               | yes           |
      | (separator)                                    |               |
      | Connected Apps                                 | no            |
      | Claude — used in the last hour                 | yes           |
      | Claude Code — used yesterday                   | yes           |
      | iMessage Fire Bridge for Mac — this Mac        | yes           |
      | (separator)                                    |               |
      | Quit iMessage Fire Bridge                      | yes           |
    And "Quit iMessage Fire Bridge" has the shortcut ⌘Q
    And Claude's row opens a submenu reading "Connected <the date Claude was connected>", which cannot be chosen, then a separator, then "Revoke…"
    And Claude Code's row opens a submenu reading "Connected <the date Claude Code was connected>", a separator, then "Revoke…"
    And this Mac's row opens a submenu reading "Connected <today's date>", a separator, then "Revoke…"
    And the menu-bar tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope
    And the list the bridge gave the app names, for each app, only its id, name, last-used time, connected date and whether it is this Mac
    And that list contains no client secret, token, return address or identity-document URL

  @TS002 @happyPath @status_done
  Scenario Outline: An app last used <elapsed> ago reads "<text>" in the menu
    Given the bridge is running on the emulator suite behind its public address
    And Claude Code was last used <elapsed> ago
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then Claude Code's row reads "Claude Code — <text>"

    Examples:
      | elapsed              | text                  |
      | 20 minutes           | used in the last hour |
      | 1 hour 30 minutes    | used 1 hour ago       |
      | 5 hours 10 minutes   | used 5 hours ago      |
      | 30 hours             | used yesterday        |
      | 3 days 4 hours       | used 3 days ago       |

  @TS003 @happyPath @status_done
  Scenario: An app that refreshes its sign-in moves to the top of the list after the app's next session refresh
    Given the bridge is running on the emulator suite behind its public address
    And Claude was last used 5 hours ago
    And Claude Code connected 10 days ago and was last used 3 days ago
    And the app is linked as the owner
    And the menu lists "Claude — used 5 hours ago", then "Claude Code — used 3 days ago", then "iMessage Fire Bridge for Mac — this Mac"
    When Claude Code refreshes its sign-in with its refresh token
    And the app's next bridge-session refresh completes
    And the owner opens the menu-bar menu
    Then the menu lists "Claude Code — used in the last hour", then "Claude — used 5 hours ago", then "iMessage Fire Bridge for Mac — this Mac"
    And Claude Code's submenu still reads "Connected <the date Claude Code was connected>"
    And the browser has not been opened

  @TS007 @edgePath @status_done
  Scenario: Registrations still waiting for a sign-in and apps unused for over 30 days are left out of the list until they are used again
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code connected 40 days ago and was last used 29 days ago
    And "Old Tool" registered itself, connected 60 days ago and was last used 31 days ago
    And "Half Tool" registered itself, but the owner never finished its sign-in
    And an earlier "Sign In…" from the app was never finished, leaving a registration under the app's name waiting for its sign-in
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then the Connected Apps section lists exactly "Claude Code — used 29 days ago", then "iMessage Fire Bridge for Mac — this Mac"
    And the list the bridge gave the app names neither Old Tool, Half Tool nor the unfinished registration
    When Old Tool refreshes its sign-in with its refresh token
    And the app's next bridge-session refresh completes
    And the owner opens the menu-bar menu
    Then the Connected Apps section lists "Old Tool — used in the last hour", then "Claude Code — used 29 days ago", then "iMessage Fire Bridge for Mac — this Mac"
    And Old Tool's submenu reads "Connected <the date Old Tool was connected>", a separator, then "Revoke…"
    And Half Tool and the unfinished registration are still not listed

  @TS008 @edgePath @status_done
  Scenario: Apps sharing a name are told apart by their connected date, and revoking one leaves the other working
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And two registrations of Claude Code are connected: the first connected 27 days ago and last used 30 hours ago, the second connected 10 days ago and last used 4 days ago
    And two registrations of Cursor are connected 12 days ago, at 9:15 AM and at 2:30 PM, and both were last used exactly when the first Claude Code was
    And an earlier registration of the app, from a link whose Keychain item was lost, connected 20 days ago and was last used 6 days ago
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then the Connected Apps section lists, in order:
      | row                                                                                                          |
      | Claude Code (connected <the date the first Claude Code was connected>) — used yesterday                      |
      | Cursor (connected <the date Cursor was connected>, 2:30 PM) — used yesterday                                 |
      | Cursor (connected <the date Cursor was connected>, 9:15 AM) — used yesterday                                 |
      | Claude Code (connected <the date the second Claude Code was connected>) — used 4 days ago                    |
      | iMessage Fire Bridge for Mac (connected <the date the earlier registration was connected>) — used 6 days ago |
      | iMessage Fire Bridge for Mac — this Mac                                                                      |
    When the owner chooses "Revoke…" in the first Claude Code's submenu
    Then a confirmation alert shows the message "Revoke “Claude Code”?"
    When the owner chooses "Revoke"
    And the bridge confirms the revoke
    Then the menu lists "Claude Code — used 4 days ago" for the second Claude Code, with no connected date in its row
    And the second Claude Code's next tool call confirms the caller is the owner, and its next refresh gives it working tokens
    And the first Claude Code's next tool call is told to sign in
    And the menu still lists both Cursor rows and the earlier registration of the app, with the same text as before

  @TS009 @edgePath @status_done
  Scenario Outline: An app registered under <registered> shows as "<display>" in its row and its alerts
    Given the bridge is running on the emulator suite behind its public address
    And an app registered under the name <registered> is connected and was last used 20 minutes ago
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then the Connected Apps section lists "<display> — used in the last hour", then "iMessage Fire Bridge for Mac — this Mac"
    When the owner chooses "Revoke…" in that app's submenu
    Then a confirmation alert shows the message "Revoke “<display>”?"
    And its detail reads "<display> is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again."
    When the owner chooses "Revoke" while the revoke is in flight
    Then that app's row reads "<display> — revoking…", cannot be chosen and opens no submenu
    When the bridge confirms the revoke
    Then the menu no longer lists that app

    Examples:
      | registered                                                    | display                                  |
      | "Claude Code" followed by a newline and a bell character      | Claude Code                              |
      | "Research Assistant for the Quarterly Review" (43 characters) | Research Assistant for the Quarterly Re… |
      | an empty name                                                 | Unnamed app                              |
      | no name at all                                                | Unnamed app                              |

  #---------------------------------------------------------------------------
  # TSM002: Revoking an App
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_done
  Scenario: Revoking another app signs it out everywhere at once while every other app keeps working
    Given the bridge is running on the emulator suite behind its public address
    And Claude and Claude Code are connected
    And the app is linked as the owner
    And Claude and Claude Code have just refreshed and each holds an access token that has not expired
    When the owner chooses "Revoke…" in Claude's submenu
    Then a confirmation alert shows the message "Revoke “Claude”?"
    And its detail reads "Claude is signed out of the bridge right away, and nothing it holds works anymore. To use it again, reconnect it from the app and sign in again."
    And its buttons are "Revoke", the default, and "Cancel", the cancel button
    When the owner chooses "Revoke" while the revoke is in flight
    Then Claude's row reads "Claude — revoking…", cannot be chosen and opens no submenu
    When the bridge confirms the revoke
    Then the menu no longer lists Claude
    And Claude's next tool call, made with its unexpired access token, is told to sign in and is pointed to the bridge's resource metadata
    And the menu still lists "Claude Code" and "iMessage Fire Bridge for Mac — this Mac" with the same last-used text as before
    And Claude's next refresh is refused with a sign-in failure saying the owner signed it out and it must sign in again
    And Claude Code's next tool call confirms the caller is the owner, and its next refresh gives it working tokens
    And the menu still shows "Linked", and an open send request created now reaches the app within 2 seconds
    And the bridge's log names Claude's registration as revoked and contains none of Claude's tokens

  @TS005 @happyPath @status_done
  Scenario: Revoking this Mac from its own menu signs it out at once, and "Sign In…" links it again as a new registration
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected
    And the app is linked as the owner and holds an access token that has not expired
    When the owner chooses "Revoke…" in the submenu of "iMessage Fire Bridge for Mac — this Mac"
    Then a confirmation alert shows the message "Revoke this Mac?"
    And its detail reads "This Mac signs out of the bridge right away and stops receiving send requests. To link it again, choose Sign In… from this menu."
    And its buttons are "Revoke", the default, and "Cancel", the cancel button
    When the owner chooses "Revoke"
    Then as soon as the bridge confirms the revoke, and within one access-token lifetime, the menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…"
    And the access token the app held, still unexpired, gets no sign-in token at the bridge's Firebase sign-in exchange and no connected-apps list
    And the menu has no Connected Apps section
    And the app is no longer signed in to Firebase
    And the app holds no open send requests, and an open send request created now does not reach it within 2 seconds
    And the Keychain holds nothing for the app
    And the refresh token the app held is refused with a sign-in failure saying the owner signed it out
    And Claude Code's next tool call confirms the caller is the owner
    And the browser has not been opened
    When the owner chooses "Sign In…" from the menu
    Then the menu shows "Signing in…"
    And the app has registered itself with the bridge as a new registration
    And the browser is opened once, on the bridge's consent page showing the app's name
    When the owner signs in with their Google account and approves the app
    Then the menu shows "Linked"
    And the menu lists Claude Code, then exactly one "iMessage Fire Bridge for Mac — this Mac" row, which is the new registration
    And the app's revoked registration is not listed

  @TS010 @edgePath @status_done
  Scenario: Cancelling the confirmation, or choosing "Revoke…" again while it is open, revokes nothing
    Given the bridge is running on the emulator suite behind its public address
    And Claude and Claude Code are connected
    And the app is linked as the owner
    And the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac"
    When the owner chooses "Revoke…" in Claude's submenu
    Then a confirmation alert shows the message "Revoke “Claude”?"
    When the owner chooses "Revoke…" in Claude Code's submenu while that alert is open
    Then no second alert is shown
    When the owner chooses "Cancel"
    Then the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac", with the same text as before and none of them revoking
    And the app has made no revoke call to the bridge
    And Claude's and Claude Code's next tool calls each confirm the caller is the owner

  @TS011 @edgePath @status_done
  Scenario: An app connected before revocation existed is listed and keeps working until its first revoke, which signs it out
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code connected before revocation existed, registering 2 days ago
    And the app is linked as the owner
    When the owner opens the menu-bar menu
    Then the menu lists "Claude Code — used 2 days ago", then "iMessage Fire Bridge for Mac — this Mac"
    And Claude Code's submenu reads "Connected <the date 2 days ago>", a separator, then "Revoke…"
    And Claude Code's tool call with the access token it held from before confirms the caller is the owner
    When the owner chooses "Revoke…" in Claude Code's submenu, then "Revoke"
    And the bridge confirms the revoke
    Then the menu no longer lists Claude Code
    And Claude Code's tool call with that same access token, still unexpired, is told to sign in
    And the refresh token Claude Code held from before is refused with a sign-in failure saying the owner signed it out and it must sign in again

  #---------------------------------------------------------------------------
  # TSM003: Signing a Revoked App In Again
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_done
  Scenario Outline: <name>, which <kind>, signs in again on the consent page after a revoke and works again, while its old sign-in stays dead
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And <name> is connected and holds an access token and a refresh token
    And the app is linked as the owner
    And the owner has revoked <name> from the menu
    When <name> starts sign-in again using <identity>
    Then the consent page shows the name "<name>" and the host it will return to
    And no new registration is created for <name>
    When the owner signs in with their Google account and approves <name>
    And <name> exchanges the sign-in code, with its PKCE verifier, for tokens
    Then <name>'s tool call with its new access token confirms the caller is the owner
    And <name>'s refresh with its new refresh token gives it working tokens
    And the refresh token <name> held before the revoke is still refused with a sign-in failure
    When the app's next bridge-session refresh completes
    And the owner opens the menu-bar menu
    Then the menu lists "<name> — used in the last hour"
    And its submenu reads "Connected <today's date>", a separator, then "Revoke…"

    Examples:
      | name        | kind                            | identity                    |
      | Claude      | publishes its identity document | its published identity URL  |
      | Claude Code | registered itself               | its existing registration   |

  @TS012 @errorPath @status_done
  Scenario: A sign-in code issued before the owner revoked the app is refused at the exchange, and only a fresh consent brings it back
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected
    And the owner has signed in with their Google account and approved a new sign-in for Claude Code, which holds its sign-in code without exchanging it
    And the app is linked as the owner
    And the owner has then revoked Claude Code, as the menu does
    When Claude Code exchanges that sign-in code, with its PKCE verifier, for tokens
    Then it is refused with a sign-in failure saying the owner signed it out and it must sign in again
    And it is issued no tokens
    And the connected-apps list the bridge gives the app does not name Claude Code
    When Claude Code starts sign-in again using its existing registration
    And the owner signs in with their Google account and approves Claude Code
    And Claude Code exchanges the new sign-in code, with its PKCE verifier, for tokens
    Then Claude Code's tool call with its new access token confirms the caller is the owner
    And the connected-apps list the bridge gives the app names Claude Code again

  #---------------------------------------------------------------------------
  # TSM004: When Listing or Revoking Fails
  #---------------------------------------------------------------------------

  @TS013 @errorPath @status_done
  Scenario Outline: When the list fails because <cause>, the menu says so, keeps the link and any rows it had, and recovers on the next fetch
    Given the bridge is running on the emulator suite behind its public address
    And Claude is connected and was last used 20 minutes ago
    And the bridge's list calls fail because <cause>
    When the app is linked as the owner
    And the owner opens the menu-bar menu
    Then the menu reads, in order:
      | line                                  | can be chosen |
      | Linked                                | no            |
      | Bridge: <the emulator's Hosting host> | no            |
      | (separator)                           |               |
      | Cloud copy up to date                 | no            |
      | Rebuild Cloud Copy…                   | yes           |
      | Rebuild Schedule                      | yes           |
      | (separator)                           |               |
      | Connected Apps                        | no            |
      | Couldn’t load connected apps          | no            |
      | (separator)                           |               |
      | Quit iMessage Fire Bridge             | yes           |
    And the menu-bar tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope
    And <log check>
    When <recovery>
    And the owner opens the menu-bar menu
    Then the Connected Apps section lists "Claude — used in the last hour", then "iMessage Fire Bridge for Mac — this Mac", with no failure line
    When the bridge's list calls fail again because <cause>
    And the owner opens the menu-bar menu
    Then the Connected Apps section lists "Claude — used in the last hour", then "iMessage Fire Bridge for Mac — this Mac", then "Couldn’t refresh connected apps", which cannot be chosen
    And Claude's row still opens its submenu ending in "Revoke…"
    And the menu still shows "Linked", the tooltip still reads "iMessage Fire Bridge: Linked" and the icon is still the solid envelope
    When <recovery>
    And the owner opens the menu-bar menu
    Then the Connected Apps section lists "Claude — used in the last hour", then "iMessage Fire Bridge for Mac — this Mac", with no failure line
    And the browser has not been opened

    Examples:
      | cause                                                      | recovery                                    | log check                                                              |
      | the bridge stops answering them                            | the bridge answers the list calls again     | no log check applies                                                   |
      | the bridge answers them with a server error                | the bridge answers the list calls again     | no log check applies                                                   |
      | the bridge has moved to an API version one above the app's | the bridge is back on the app's API version | the app's log names the app's API version and the bridge's API version |

  @TS014 @errorPath @status_done
  Scenario Outline: A revoke of <target> that fails because <cause> puts the row back and explains why, and nothing is revoked
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude is connected
    And the app is linked as the owner
    And the menu lists Claude, then "iMessage Fire Bridge for Mac — this Mac"
    When the owner chooses "Revoke…" in the submenu of "<row>"
    And <cause>
    And the owner chooses "Revoke"
    Then an alert shows the message "<message>"
    And its detail reads "<detail>"
    And its only button is "OK"
    And the app tried the revoke once and did not try it again on its own
    And the app asked the bridge for the list again after the revoke failed
    When the owner chooses "OK"
    And <recovery>
    And the owner opens the menu-bar menu
    Then the menu shows "Linked" and lists Claude, then "iMessage Fire Bridge for Mac — this Mac", neither of them revoking
    And the row "<row>" can be chosen and opens its submenu ending in "Revoke…"
    And <still works>

    Examples:
      | target   | row                                     | cause                                                      | recovery                                    | message                  | detail                                                                                 | still works                                                       |
      | Claude   | Claude — used in the last hour          | the Mac has no network                                     | the network returns                         | Couldn’t revoke “Claude” | This Mac is offline, so Claude is still connected. Try again when the network is back. | Claude's next tool call confirms the caller is the owner          |
      | this Mac | iMessage Fire Bridge for Mac — this Mac | the Mac has no network                                     | the network returns                         | Couldn’t revoke this Mac | This Mac is offline, so this Mac is still linked. Try again when the network is back.  | an open send request created now reaches the app within 2 seconds |
      | Claude   | Claude — used in the last hour          | the bridge stops answering revoke calls                    | the bridge answers the revoke calls again   | Couldn’t revoke “Claude” | The bridge didn’t answer, so Claude is still connected. Try again in a moment.         | Claude's next tool call confirms the caller is the owner          |
      | this Mac | iMessage Fire Bridge for Mac — this Mac | the bridge answers revoke calls with a server error        | the bridge answers the revoke calls again   | Couldn’t revoke this Mac | The bridge didn’t answer, so this Mac is still linked. Try again in a moment.          | an open send request created now reaches the app within 2 seconds |
      | Claude   | Claude — used in the last hour          | the bridge has moved to an API version one above the app's | the bridge is back on the app's API version | Couldn’t revoke “Claude” | The bridge didn’t answer, so Claude is still connected. Try again in a moment.         | Claude's next tool call confirms the caller is the owner          |

  @TS015 @errorPath @status_done
  Scenario Outline: A <call> refused because the app's session expired is made again after a silent session renewal
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude and Claude Code are connected
    And the app is linked as the owner
    And the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac"
    And the bridge's next answer to the app's <call> is a sign-in failure for an expired access token
    When <action>
    Then <outcome>
    And the Keychain holds a new token pair for the app, and the app made the <call> again with its new access token
    And no failure line and no failure alert is shown
    And the menu still shows "Linked"
    And Claude Code's next tool call confirms the caller is the owner
    And the browser has not been opened

    Examples:
      | call        | action                                                         | outcome                                                                                 |
      | list call   | the owner opens the menu-bar menu                              | the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac" |
      | revoke call | the owner chooses "Revoke…" in Claude's submenu, then "Revoke" | the menu no longer lists Claude, and Claude's next tool call is told to sign in         |

  @TS016 @errorPath @status_done
  Scenario Outline: Revoking an app whose registration <change> ends with its row gone and no failure alert
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude and Claude Code are connected
    And the app is linked as the owner
    And the menu lists Claude, then Claude Code, then "iMessage Fire Bridge for Mac — this Mac"
    And Claude's registration <change>
    When the owner chooses "Revoke…" in Claude's submenu, then "Revoke"
    Then no alert is shown besides the confirmation
    And the menu no longer lists Claude, and still lists Claude Code, then "iMessage Fire Bridge for Mac — this Mac"
    And the app asked the bridge for the list again after the revoke
    And <bridge afterwards>
    And Claude Code's next tool call confirms the caller is the owner

    Examples:
      | change                                             | bridge afterwards                                                                                                                |
      | has been removed from the bridge by the test       | the bridge holds no registration for Claude, and the revoke created none                                                         |
      | has already been revoked by an earlier revoke call | the bridge answered the second revoke as done, still holds Claude's registration, and Claude's next tool call is told to sign in |

  #---------------------------------------------------------------------------
  # TSM005: Only the Mac App Lists and Revokes, and Only at Its Own API Version
  #---------------------------------------------------------------------------

  @TS017 @errorPath @status_done
  Scenario Outline: <token> used for <attempt> is told to sign in, and each token still works where it belongs
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected and holds an access token issued for the bridge's MCP address
    And the app holds an access token the bridge issued to it for the bridge's public address
    When <token> is used for <attempt>
    Then the caller is refused as not signed in
    And <nothing happened>
    And Claude Code's next tool call with its own access token confirms the caller is the owner
    And the app's own access token gets the connected-apps list at the matching API version, naming Claude Code

    Examples:
      | token                                                   | attempt                                             | nothing happened                                                          |
      | the app's access token for the bridge's public address  | a tool call                                         | the caller is pointed to the bridge's resource metadata, and no tool runs |
      | Claude Code's access token for the bridge's MCP address | the connected-apps list at the matching API version | the answer lists no apps                                                  |
      | Claude Code's access token for the bridge's MCP address | a revoke of Claude Code at the matching API version | nothing is revoked                                                        |

  @TS018 @errorPath @status_done
  Scenario Outline: A <call> sent with <problem> gets <answer> and changes nothing
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And Claude Code is connected
    And the app holds an access token the bridge issued to it for the bridge's public address
    When the app's access token is used for a <call> sent with <problem>
    Then the answer is <answer>
    And the answer lists no apps and revokes nothing
    And no registration has been created or changed
    And Claude Code's next tool call confirms the caller is the owner
    And the app's access token gets the connected-apps list at the matching API version, naming Claude Code

    Examples:
      | call                  | problem                                       | answer                                                                     |
      | connected-apps list   | an API version that is not a whole number     | a bad request (400 invalid_request)                                        |
      | revoke of Claude Code | an API version that is not a whole number     | a bad request (400 invalid_request)                                        |
      | connected-apps list   | an API version one above the bridge's         | an API mismatch (409 incompatible_api_version) naming the bridge's version |
      | revoke of Claude Code | an API version one below the bridge's         | an API mismatch (409 incompatible_api_version) naming the bridge's version |
      | revoke                | an id that is not 64 lowercase hex characters | a bad request (400 invalid_request)                                        |
      | revoke                | a well-formed id that no registration has     | not found (404 not_found)                                                  |
