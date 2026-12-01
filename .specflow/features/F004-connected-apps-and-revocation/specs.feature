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
# Coverage: Happy Path Only (round 1). Errors and edges (failed fetch and revoke alerts, 401/404/409
# answers, the /mcp audience check, pending and 30-day-old registrations, duplicate names, tokens issued
# before versioning) are left for the Balanced round.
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

  @TS001 @happyPath @status_pending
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

  @TS002 @happyPath @status_pending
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

  @TS003 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM002: Revoking an App
  #---------------------------------------------------------------------------

  @TS004 @happyPath @status_pending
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

  @TS005 @happyPath @status_pending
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

  #---------------------------------------------------------------------------
  # TSM003: Signing a Revoked App In Again
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_pending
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
