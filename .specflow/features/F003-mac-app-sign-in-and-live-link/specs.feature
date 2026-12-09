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
# "The bridge stops answering" means the bridge's public address refuses connections, through a test
# stand-in in front of the Hosting emulator, while the Auth and Firestore emulators keep answering; "the
# bridge answers again" ends it. "The Mac has no network" means every connection the app makes, to the
# bridge and to Firebase, fails as it does with no network, through a test stand-in; "the network returns"
# ends it.
# "Within one access-token lifetime" means within the emulator bridge's 5-second access-token lifetime.
# The app's sign-in flow timeout (TS011) is shortened for the test.
# "The owner cancels macOS's prompt to unlock the keychain" (TS014, TS021-TS024) is replayed: from then on, every
# Keychain read the app makes gets `security`'s answer for a cancelled unlock prompt from a test runner, because a
# test cannot answer a real prompt. "The owner unlocks the keychain at macOS's prompt" ends the replay, so the
# app's next read is answered by the dedicated test keychain itself. The replay itself never changes the app's item
# in the dedicated test keychain. "The app asks the Keychain" is one read of the app's item, counted through that runner;
# while the login keychain is locked, each one is a macOS unlock prompt the owner sees.
# "The app's stored sign-in has expired" (TS017) means the Keychain holds the app's registration and a
# refresh token whose 30-day lifetime has passed, minted for the test with the emulator bridge's signing key.
# "The owner-claim session" (TS019) is a Firebase sign-in with the token the bridge's public address mints for
# the owner's access token, carrying the owner claim. "Another account" is an account other than the owner's
# that the test creates as an administrator, since sign-up is disabled.
# "An app on an API version one below (or above) the bridge's" (TS020) is the app with its API version set
# for the test; the bridge runs its own.
#
# Manual verification on production (not scenarios, never automated against production):
#   - A real Google sign-in from the app.
#   - After a rebuild, the Keychain shows no prompt and the token refresh still works.
#   - The Background Items approval for the LaunchAgent, the start at login, and the restart after a
#     real crash (a menu Quit stays quit until the next login).
#   - VoiceOver on the image-only menu-bar item (it falls back to the tooltip).
#   - The owner claim and the live listener surviving a Firebase ID-token refresh on a run longer than an hour.
#   - The deployed Service Account Token Creator grant.
#   - The real `security` exit status and error text for each refusal the app treats as a locked keychain (a
#     cancelled unlock prompt, a prompt macOS could not show, a failed authentication). Then lock the login
#     keychain, start the app, cancel the prompt, choose "Unlock Keychain…" and enter the password: the menu
#     shows "Linked" with no browser.

Feature: Mac App Sign-In and Live Link

  #---------------------------------------------------------------------------
  # TSM001: Linking the Mac — First Sign-In
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: On first launch the app shows "Signed out", and the owner signs in once in the browser from "Sign In…" and the app becomes linked
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the app and the bridge share the same API version
    And the Keychain holds nothing for the app
    When the owner launches the app
    Then the menu shows "Signed out" with its "Sign In…" action
    And no browser has been opened, and the app has not registered itself with the bridge
    When the owner chooses "Sign In…" from the menu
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

  @TS002 @happyPath @status_done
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

  @TS011 @errorPath @status_done
  Scenario: A browser sign-in the owner never finishes returns the app to "Signed out", and "Sign In…" starts it again and links
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the Keychain holds nothing for the app
    And the owner has launched the app and the menu shows "Signing in…"
    When the owner leaves the browser without signing in until the sign-in flow times out
    Then the menu shows "Signed out" with the detail "Sign in to link this Mac to the bridge." and the action "Sign In…"
    And the app's return address on this Mac no longer accepts connections
    And the Keychain holds no tokens for the app
    When the owner chooses "Sign In…" from the menu
    Then the menu shows "Signing in…"
    And the browser is opened once more, on the bridge's consent page
    And the app has not registered itself with the bridge a second time
    When the owner signs in with their Google account and approves the app
    Then the menu shows "Linked"

  #---------------------------------------------------------------------------
  # TSM002: Receiving Send Requests Live
  #---------------------------------------------------------------------------

  @TS003 @happyPath @status_done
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

  @TS004 @happyPath @status_done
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

  @TS005 @happyPath @status_done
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

  @TS006 @happyPath @status_done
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

  @TS012 @errorPath @status_done
  Scenario: A bridge-session refresh that cannot reach the bridge keeps the sign-in and the live link, and the app recovers on its own
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When the bridge stops answering and the app's next bridge-session refresh comes due
    Then the menu shows "Needs attention: bridge unreachable" with the detail "Retrying on its own."
    And the Keychain still holds the app's registration and tokens
    And an open send request created now still reaches the app within 2 seconds
    And the browser has not been opened
    When the bridge answers again
    Then the app refreshes its bridge session on its own, without the browser being opened
    And the menu shows "Linked"

  @TS013 @errorPath @status_done
  Scenario Outline: A start while <outage> opens no browser, says why in the menu, and links on its own once <recovery>
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And <outage>
    When the app is started
    Then the menu-bar item appears and its menu shows "<status line>" with the detail "<detail line>"
    And the browser has not been opened
    And the Keychain still holds the app's registration and tokens
    When an open send request is created in the bridge's outbox
    And <recovery>
    Then the menu shows "Linked" without the browser being opened
    And the app holds the send request created while it could not link, exactly once

    Examples:
      | outage                           | recovery                 | status line                         | detail line                        |
      | the Mac has no network           | the network returns      | Needs attention: network down       | Retrying when the network is back. |
      | the bridge has stopped answering | the bridge answers again | Needs attention: bridge unreachable | Retrying on its own.               |

  @TS014 @edgePath @status_done
  Scenario Outline: A start whose stored credential cannot be used opens no browser, keeps the stored item, and logs none of it
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And <keychain problem>
    When the app is started
    Then the menu-bar item appears and its menu shows "<status line>" with the detail "<detail line>"
    And the menu offers <offer>
    And the browser has not been opened
    And the app has not registered itself with the bridge again
    And the app's Keychain item is left as it was
    And no log the app wrote contains any part of the item's value

    Examples:
      | keychain problem                                                               | status line                      | detail line                                  | offer                         |
      | the login keychain is locked and the owner cancels macOS's prompt to unlock it | Needs attention: keychain locked | Enter the keychain password when macOS asks. | the action "Unlock Keychain…" |
      | the app's Keychain item holds a value that is not a readable bridge credential | Signed out                       | Sign in to link this Mac to the bridge.      | the action "Sign In…"         |

  @TS021 @errorPath @status_done
  Scenario: After the owner cancels the unlock prompt at start, unlocking through "Unlock Keychain…" links the app with no browser and no new registration
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And the login keychain is locked and the owner cancels macOS's prompt to unlock it
    When the app is started
    Then the menu-bar item appears and its menu shows "Needs attention: keychain locked" with the action "Unlock Keychain…"
    When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt
    Then the app asks the Keychain once for that choice
    And the menu shows "Linked" without the browser being opened
    And the app has not registered itself with the bridge again
    And an open send request created now reaches the app within 2 seconds

  @TS022 @errorPath @status_done
  Scenario: After each refused unlock prompt the app never asks the Keychain again on its own, only when the owner chooses "Unlock Keychain…"
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And the login keychain is locked and the owner cancels macOS's prompt to unlock it
    When the app is started
    Then the menu-bar item appears and its menu shows "Needs attention: keychain locked"
    When more than one access-token lifetime passes, and the Mac has no network and then the network returns
    Then the app has not asked the Keychain again since it started
    And the menu still shows "Needs attention: keychain locked" with the action "Unlock Keychain…"
    When the owner chooses "Unlock Keychain…" from the menu and cancels macOS's prompt again
    Then the app asks the Keychain once for that choice
    And the menu still shows "Needs attention: keychain locked" with the action "Unlock Keychain…"
    When more than one access-token lifetime passes
    Then the app has not asked the Keychain again since that choice
    And the browser has not been opened
    And the app has not registered itself with the bridge again
    And the app's Keychain item is left as it was

  @TS023 @edgePath @status_done
  Scenario: Choosing "Unlock Keychain…" after the app's Keychain item is gone shows "Signed out" without opening the browser
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And the login keychain is locked and the owner cancels macOS's prompt to unlock it
    And the app was started and its menu shows "Needs attention: keychain locked"
    And the app's item has since been deleted from the Keychain
    When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt
    Then the menu shows "Signed out" with the detail "Sign in to link this Mac to the bridge." and the action "Sign In…"
    And the browser has not been opened
    And the app has not registered itself with the bridge again
    When the owner chooses "Sign In…" from the menu
    Then the menu shows "Signing in…"
    And the browser is opened once, on the bridge's consent page

  @TS024 @errorPath @status_done
  Scenario: A bridge-session refresh refused because the keychain is locked keeps the live link and waits for the owner, and "Unlock Keychain…" resumes the refreshes
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    And the login keychain is locked and the owner cancels macOS's prompt to unlock it
    When the app's next bridge-session refresh comes due
    Then the menu shows "Needs attention: keychain locked" with the detail "Enter the keychain password when macOS asks." and the action "Unlock Keychain…"
    And the app is still signed in to Firebase carrying the owner claim
    And an open send request created now still reaches the app within 2 seconds
    And the app's Keychain item is left as it was
    And the browser has not been opened
    When more than one access-token lifetime passes
    Then the app has not asked the Keychain again since that refresh came due
    And the app has made no bridge-session refresh since that refresh came due
    And the menu still shows "Needs attention: keychain locked"
    When the owner chooses "Unlock Keychain…" from the menu and unlocks the keychain at macOS's prompt
    Then the app refreshes its bridge session without the browser being opened
    And the menu shows "Linked"
    And the Keychain now holds the new access token and the new refresh token in place of the old ones
    When the refreshed access token nears the end of its lifetime
    Then the app refreshes again on its own and stays linked

  #---------------------------------------------------------------------------
  # TSM004: Menu-Bar Status
  #---------------------------------------------------------------------------

  @TS007 @happyPath @status_done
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
      | state      | status line | detail line                             | action                   | icon    |
      | Signed out | Signed out  | Sign in to link this Mac to the bridge. | Sign In…                 | outline |
      | Signing in | Signing in… | Finish in your browser.                 | Open Sign-In Page Again… | outline |

  @TS008 @happyPath @status_done
  Scenario: The menu for the "Linked" state names the bridge and offers no action besides Quit
    Given the app is in the "Linked" state for the emulator build, with the cloud copy up to date
    When the owner opens the menu-bar menu
    Then the first line reads "Linked" and cannot be chosen
    And the second line reads "Bridge: <the emulator's Hosting host>" and cannot be chosen
    And besides the cloud-copy section (F007) and the Connected Apps section (F004) the menu offers no action other than "Quit iMessage Fire Bridge" with the shortcut ⌘Q, after a separator
    And the menu-bar tooltip reads "iMessage Fire Bridge: Linked"
    And the menu-bar icon is the solid envelope

  @TS015 @errorPath @status_done
  Scenario Outline: The menu for the "<state>" state shows its status and detail, offers <offer>, then Quit
    Given the app is in the "<state>" state
    When the owner opens the menu-bar menu
    Then the first line reads "<status line>" and cannot be chosen
    And the second line reads "<detail line>" and cannot be chosen
    And the menu offers <offer>
    And the menu ends with a separator and "Quit iMessage Fire Bridge" with the shortcut ⌘Q
    And the menu-bar tooltip reads "iMessage Fire Bridge: <status line>"
    And the menu-bar icon is the <icon>

    Examples:
      | state                                    | status line                          | detail line                                  | offer                         | icon                                  |
      | Signed out after the bridge ended it     | Signed out                           | The bridge ended this sign-in.               | the action "Sign In…"         | outline envelope                      |
      | Bridge unreachable                       | Needs attention: bridge unreachable  | Retrying on its own.                         | no action besides Quit        | solid envelope with the attention dot |
      | Network down                             | Needs attention: network down        | Retrying when the network is back.           | no action besides Quit        | solid envelope with the attention dot |
      | App older (app API v1, bridge API v2)    | Needs attention: update the app      | App API v1, bridge API v2.                   | no action besides Quit        | solid envelope with the attention dot |
      | Bridge older (app API v2, bridge API v1) | Needs attention: redeploy the bridge | App API v2, bridge API v1.                   | no action besides Quit        | solid envelope with the attention dot |
      | Keychain locked                          | Needs attention: keychain locked     | Enter the keychain password when macOS asks. | the action "Unlock Keychain…" | solid envelope with the attention dot |

  #---------------------------------------------------------------------------
  # TSM005: Building the App and Deploying the Bridge
  #---------------------------------------------------------------------------

  @TS009 @happyPath @status_done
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

  @TS010 @happyPath @status_done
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

  #---------------------------------------------------------------------------
  # TSM006: When the Bridge Ends the App's Sign-In
  #---------------------------------------------------------------------------

  @TS016 @errorPath @status_done
  Scenario Outline: When <cause>, the linked app signs out cleanly within one access-token lifetime and can start a new sign-in
    Given the bridge is running on the emulator suite behind its public address
    And the app is linked as the owner
    When <cause>
    Then within one access-token lifetime the menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…"
    And the app is no longer signed in to Firebase
    And the app holds no open send requests, and an open send request created after that does not reach it within 2 seconds
    And the Keychain no longer holds the app's tokens
    And the browser has not been opened
    When the owner chooses "Sign In…" from the menu
    Then the menu shows "Signing in…"
    And the browser is opened once, on the bridge's consent page showing the app's name

    Examples:
      | cause                                           |
      | the owner's account is disabled                 |
      | the owner's account is deleted                  |
      | the app's registration is revoked at the bridge |

  @TS017 @errorPath @status_done
  Scenario Outline: A start from a stored sign-in the bridge no longer accepts, because <reason>, shows "Signed out" and opens no browser
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And <reason>
    When the app is started
    Then the menu-bar item appears and its menu shows "Signed out" with the detail "The bridge ended this sign-in." and the action "Sign In…"
    And the browser has not been opened
    And the app is not signed in to Firebase
    And the Keychain no longer holds the app's tokens

    Examples:
      | reason                                                         |
      | the owner's account was disabled while the app was not running |
      | the app's stored sign-in has expired                           |

  #---------------------------------------------------------------------------
  # TSM007: Owner-Only Access to the Live Link
  #---------------------------------------------------------------------------

  @TS018 @errorPath @status_done
  Scenario Outline: A caller that <misuse> at the bridge's Firebase sign-in exchange gets no sign-in token
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And the app holds an access token the bridge issued to it for the bridge's public address
    When a caller asks the bridge's public address for a Firebase sign-in at the matching API version and <misuse>
    Then the caller is refused as not signed in, and gets no sign-in token
    And no Firebase account other than the owner's exists
    And the app's own access token still gets a sign-in token for the owner's account carrying the owner claim

    Examples:
      | misuse                                                                   |
      | sends no access token                                                    |
      | sends an access token signed by another key                              |
      | sends an access token that has expired                                   |
      | sends the app's refresh token as the access token                        |
      | sends an access token issued to a connector for the bridge's MCP address |

  @TS019 @errorPath @status_done
  Scenario Outline: The bridge's rules deny <who> trying to <attempt>, and the outbox is unchanged
    Given the bridge is running on the emulator suite behind its public address
    And the bridge's outbox holds an open send request
    When <who> tries to <attempt>
    Then the attempt is denied
    And the outbox holds only that send request, exactly as it was

    Examples:
      | who                                                      | attempt                                |
      | a client that is not signed in                           | read the open send request             |
      | the owner's own Google sign-in, which has no owner claim | read the open send request             |
      | another account's sign-in, without the owner claim       | read the open send request             |
      | the owner-claim session                                  | change the open send request's status  |
      | the owner-claim session                                  | create a send request                  |
      | the owner-claim session                                  | delete the open send request           |
      | the owner-claim session                                  | read the bridge's client registrations |

  #---------------------------------------------------------------------------
  # TSM008: Linking Across App and Bridge Versions
  #---------------------------------------------------------------------------

  @TS020 @errorPath @status_done
  Scenario Outline: An app on an API version <relation> the bridge's opens no listener and the menu says to <fix>
    Given the bridge is running on the emulator suite behind its public address
    And the owner signed in once and the app is not running
    And the app is on an API version <relation> the bridge's
    When the app is started
    Then the menu-bar item appears and its menu shows "Needs attention: <fix>"
    And the detail reads "App API vN, bridge API vM.", where N is the app's API version and M is the bridge's
    And the app is not signed in to Firebase
    And an open send request created now does not reach the app within 2 seconds
    And the browser has not been opened
    And the Keychain still holds the app's registration and tokens

    Examples:
      | relation  | fix                 |
      | one below | update the app      |
      | one above | redeploy the bridge |
