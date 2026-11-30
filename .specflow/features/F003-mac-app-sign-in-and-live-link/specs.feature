# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting), never the
# production project. The app is the emulator build, so its bridge address is the Hosting emulator's.
# "The owner signs in with their Google account" means a Google sign-in on the Auth emulator for the
# admin-created owner user, driven by a test browser opener that stands in for the real browser.
# "The Keychain" is a dedicated test keychain reached through the same macOS `security` tool the app
# uses in production, never the owner's login keychain. "Restarting the app" means stopping and
# starting the app's main process in the test; launchd itself is not involved.
# "The build install step plan" (TSM005) is the list of `launchctl` commands the build's install step
# would run, recorded by a fake launchctl runner and inspected without touching the real launchd.
# "The deploy command plan" (TSM005) is the list of commands the one-command deploy would run,
# inspected without running them and without calling gcloud.
#
# Manual verification on production (not scenarios, never automated against production):
#   - A real Google sign-in from the app.
#   - After a rebuild, the Keychain shows no prompt and the token refresh still works.
#   - The Background Items approval for the LaunchAgent, the start at login, and the restart after a
#     real crash (a menu Quit stays quit until the next login).
#   - VoiceOver on the image-only menu-bar item (it falls back to the tooltip).
#   - The owner claim and the live listener surviving a Firebase ID-token refresh on a run longer than an hour.
#   - The deployed Service Account Token Creator grant.

Feature: Mac App Sign-In and Live Link

  #---------------------------------------------------------------------------
  # TSM001: Linking the Mac — First Sign-In
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_pending
  Scenario: On first launch the owner signs in once in the browser and the app becomes linked
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the app and the bridge share the same API version
    And the Keychain holds nothing for the app
    When the owner launches the app
    Then the menu shows "Signing in…" with the detail "Finish in your browser."
    And the app has registered itself with the bridge and stored that registration in the Keychain
    And the browser has been opened exactly once, on the bridge's consent page
    And the consent page shows the app's name and a return address on this Mac
    When the owner signs in with their Google account and approves the app
    Then the app's access token and refresh token are stored in the Keychain
    And the app's return address on this Mac no longer accepts connections
    And the app is signed in to Firebase as the owner's account, carrying the owner claim
    And the menu shows "Linked" with the detail "Bridge: <the emulator's Hosting host>"
    And the menu-bar tooltip reads "iMessage Fire Bridge: Linked"
    And the app's registration and tokens appear in no file the app wrote, in none of its logs, and on the command line of no process it started

  @TS002 @happyPath @status_pending
  Scenario: The owner reopens the sign-in page from the menu and finishes signing in there
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Keychain holds nothing for the app
    And the owner has launched the app and the menu shows "Signing in…"
    When the owner chooses "Open Sign-In Page Again…" from the menu
    Then the browser is opened once more, on the same consent page as before
    And the app has not registered itself with the bridge a second time
    When the owner signs in with their Google account and approves the app on the reopened page
    Then the menu shows "Linked"

  #---------------------------------------------------------------------------
  # TSM002: Receiving Send Requests Live
  #---------------------------------------------------------------------------

  @TS003 @happyPath @status_pending
  Scenario: Open send requests reach the linked app within 2 seconds and their status changes arrive in order
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When an open send request is created in the bridge's outbox
    Then the app holds that send request within 2 seconds
    When the send request's status changes from "queued" to "claimed" and then to "sending"
    Then the app sees each status change in the order it happened
    When the send request leaves the open statuses
    Then the app no longer holds it among its open send requests
    And no log the app wrote contains the send request's text or recipient

  @TS004 @happyPath @status_pending
  Scenario: The link keeps delivering send requests after the app's Firebase sign-in refreshes
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When the app's Firebase sign-in is refreshed
    Then the app is still signed in to Firebase carrying the owner claim
    And the menu still shows "Linked"
    When an open send request is created in the bridge's outbox
    Then the app holds that send request within 2 seconds

  #---------------------------------------------------------------------------
  # TSM003: Staying Linked Without Signing In Again
  #---------------------------------------------------------------------------

  @TS005 @happyPath @status_pending
  Scenario: After the owner quits and the app starts again, it relinks with no browser and catches up on missed send requests
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is linked
    When the owner chooses "Quit iMessage Fire Bridge" from the menu
    Then the app exits successfully
    And the Keychain still holds the app's registration and tokens
    When an open send request is created in the bridge's outbox while the app is not running
    And the app is started again
    Then the menu shows "Linked" without the browser being opened
    And the app holds the send request created while it was not running, exactly once

  @TS006 @happyPath @status_pending
  Scenario: The app refreshes its bridge session on its own before each access token expires and stays linked
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When the app's current access token nears the end of its lifetime
    Then the app has refreshed its bridge session before that access token expired, without the browser being opened
    And the Keychain now holds the new access token and the new refresh token in place of the old ones
    And the menu still shows "Linked"
    When the refreshed access token also nears the end of its lifetime
    Then the app refreshes again with the newest refresh token and stays linked
    And an open send request created after the second refresh reaches the app within 2 seconds

  #---------------------------------------------------------------------------
  # TSM004: Menu-Bar Status
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_pending
  Scenario Outline: The menu for the "<state>" state shows its status, detail and action, then Quit
    Given the app is in the "<state>" state
    When the owner opens the menu-bar menu
    Then the first line reads "<status line>" and cannot be chosen
    And the second line reads "<detail line>" and cannot be chosen
    And the menu offers the action "<action>"
    And the menu ends with a separator and "Quit iMessage Fire Bridge" with the shortcut ⌘Q
    And the menu-bar tooltip reads "iMessage Fire Bridge: <status line>"
    And the menu-bar icon is the "<icon>" envelope

    Examples:
      | state       | status line  | detail line                             | action                     | icon    |
      | Signed out  | Signed out   | Sign in to link this Mac to the bridge. | Sign In…                   | outline |
      | Signing in  | Signing in…  | Finish in your browser.                 | Open Sign-In Page Again…   | outline |

  @TS008 @happyPath @status_pending
  Scenario: The menu for the "Linked" state names the bridge and offers no action besides Quit
    Given the app is in the "Linked" state for the emulator build
    When the owner opens the menu-bar menu
    Then the first line reads "Linked" and cannot be chosen
    And the second line reads "Bridge: <the emulator's Hosting host>" and cannot be chosen
    And the menu offers no action other than "Quit iMessage Fire Bridge" with the shortcut ⌘Q, after a separator
    And the menu-bar tooltip reads "iMessage Fire Bridge: Linked"
    And the menu-bar icon is the solid envelope

  #---------------------------------------------------------------------------
  # TSM005: Building the App and Deploying the Bridge
  #---------------------------------------------------------------------------

  @TS009 @happyPath @status_pending
  Scenario: One build command produces a menu-bar-only app and the LaunchAgent that keeps it running
    Given the shared workspace is installed
    When the owner runs the app's build command for the emulator build
    Then a signed menu-bar app is produced whose signature verifies on this Mac
    And the app is marked to show no Dock icon
    And the app's bridge address is the emulator's Hosting address, with no address for the owner to type
    And a per-user LaunchAgent definition for the app is written that starts it at login and restarts it only when it did not exit successfully
    And the build install step plan loads the LaunchAgent for the owner's session
    When the owner runs the app's build command again
    Then the build install step plan unloads the previous job before it loads the new one

  @TS010 @happyPath @status_pending
  Scenario: The deploy configuration carries the app's link, and the emulator suite serves it from that same configuration
    Given the shared workspace is built
    And the owner's account exists and is enabled
    And the owner holds an access token issued by the bridge
    When the emulator suite is started from the deploy configuration
    Then a request at the bridge's public address carrying the owner's access token and the matching API version gets back a sign-in token for the owner's account carrying the owner claim
    And the security rules let a session with the owner claim read open send requests in the bridge's outbox
    When the deploy command plan is inspected
    Then the plan grants the bridge function's runtime service account the Service Account Token Creator role it needs to sign Firebase sign-ins, alongside the F002 policies
    And the grant is an add-binding command that a second run leaves unchanged
