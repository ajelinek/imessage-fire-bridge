# Every scenario runs on the Firebase emulator suite (Auth, Firestore, Functions, Hosting), with
# discovery and sign-in reached through the public (Hosting) address, not the function directly.
# "Signs in with their Google account" means a Google sign-in on the Auth emulator for the
# admin-created owner user.
#
# Manual verification on production (not scenarios, never automated against production):
#   - Claude.ai connects through its real published identity, with no failed first request.
#   - Claude Code connects from the URL alone.
#   - A real Google sign-in attaches to the admin-created owner user.
#   - A real second Google account is refused and gets no token.
#   - One deploy command publishes the bridge, its security rules and its public address.
#   - The deployed expiry and cleanup policies delete expired records, and the identity document is reachable over HTTPS.

Feature: Owner-Locked MCP Connector

  #---------------------------------------------------------------------------
  # TSM001: Connecting a Client — First Sign-In
  #---------------------------------------------------------------------------

  @TS001 @happyPath @status_done
  Scenario: A self-registering client connects from the bridge URL alone and calls the identity tool as the owner
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And an MCP client that has never seen the bridge is given only the bridge's URL
    When the client calls the bridge without signing in
    Then the client is told to sign in and is pointed to the bridge's resource metadata
    And the client finds the resource metadata and the authorization server metadata at the root of the public address
    When the client registers itself with its name and return address
    And the client sends the owner to the consent page
    Then the consent page shows the client's name and the host it will return to before the owner signs in
    When the owner signs in with their Google account and approves the client
    Then the owner is returned to the client with a sign-in code
    And the client exchanges the code, with its PKCE verifier, for an access token and a refresh token
    When the client calls the identity tool with its access token
    Then the identity tool confirms the caller is the owner

  @TS002 @happyPath @status_done
  Scenario: A client with a published identity connects without registering itself
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And a client publishes an identity document, naming itself and its return address, at its own URL on the emulator's Hosting
    When the client starts sign-in using its published identity URL as its client identity
    Then the consent page shows the name and return host from the published identity
    And no self-registration is created for the client
    When the owner signs in with their Google account and approves the client
    And the client exchanges the sign-in code, with its PKCE verifier, for tokens
    Then the client's identity tool call confirms the caller is the owner

  #---------------------------------------------------------------------------
  # TSM002: Staying Connected and Being Cut Off
  #---------------------------------------------------------------------------

  @TS003 @happyPath @status_done
  Scenario: A connected client keeps calling tools across expired access tokens without the owner signing in again
    Given a client has connected and the owner has signed in once
    And the client's access token has expired
    When the client refreshes its sign-in with its refresh token
    Then the client receives a new access token and a new refresh token
    And the client's identity tool call with the new access token confirms the caller is the owner
    When that access token also expires and the client refreshes with the newest refresh token
    Then the client again receives working tokens
    And the owner never sees the consent page or a sign-in prompt again

  @TS004 @happyPath @status_done
  Scenario Outline: The owner cuts off every connected client by <action> their account
    Given two clients have connected and the owner has signed in on each
    When the owner's account is <state>
    Then neither client can refresh its sign-in
    And once each client's current access token expires, neither client can call any tool

    Examples:
      | action    | state    |
      | disabling | disabled |
      | deleting  | deleted  |

  @TS007 @errorPath @status_pending
  Scenario: Signing in to a disabled owner account at the consent page is refused and no sign-in code is issued
    Given the bridge is running on the emulator suite behind its public address
    And a client has registered itself and sent the owner to the consent page
    And the owner's account has been disabled
    When a Google sign-in for the owner's account is used to approve the client
    Then the consent page tells the owner the sign-in was refused
    And the owner is not returned to the client
    And no sign-in code is issued for the client

  #---------------------------------------------------------------------------
  # TSM003: Current and Older Protocol Clients
  #---------------------------------------------------------------------------

  @TS005 @happyPath @status_done
  Scenario Outline: A <revision> client succeeds on its first request and calls the identity tool
    Given the bridge is running on the emulator suite behind its public address
    And a client speaking MCP revision <revision> holds a valid access token for the owner
    When the client opens with <opening request>
    Then that first request succeeds with no earlier failed request
    And the client sees the identity tool in the bridge's tool list
    And the client's identity tool call confirms the caller is the owner
    And each later tool call succeeds without the client being given or sending a session identifier

    Examples:
      | revision   | opening request                         |
      | 2026-07-28 | the revision's discovery request        |
      | 2025-11-25 | the revision's initialization handshake |

  #---------------------------------------------------------------------------
  # TSM004: Workspace, Test Suite and Deploy
  #---------------------------------------------------------------------------

  @TS006 @happyPath @status_done
  Scenario: The emulator suite runs the bridge from the same configuration the one-command deploy publishes, and sign-in leaves only expiring records
    Given the shared workspace is built
    When the emulator suite is started from the deploy configuration
    Then the deploy configuration applies an expiry policy to single-use sign-in code markers
    And the deploy configuration applies a cleanup policy to unused self-registrations
    And the deploy configuration leaves account sign-up disabled
    When a client registers itself
    Then its registration is set to expire if it is never used
    When the owner signs in and the client exchanges its sign-in code
    Then the used code is kept with an expiry time that the deploy's expiry policy covers
    And the client's registration is no longer set to expire as unused

  #---------------------------------------------------------------------------
  # TSM005: Connecting a Client — Misused Codes and Tokens
  #---------------------------------------------------------------------------

  # Intended: the genuine access token surviving a sign-in code replay is by design; stateless tokens cannot be revoked (OAuth 2.1 SHOULD-revoke does not apply).
  @TS008 @errorPath @status_pending
  Scenario Outline: A client that <misuse> is refused and its genuine tokens keep working
    Given the bridge is running on the emulator suite behind its public address
    And a client has connected and the owner has signed in
    When the client <misuse>
    Then <refusal>
    And no new tokens are issued and no tool runs
    And the client's genuine access token still calls the identity tool as the owner

    Examples:
      | misuse                                                        | refusal                                                    |
      | exchanges a sign-in code it has already exchanged             | the client is told the sign-in code is invalid             |
      | exchanges a new sign-in code with the wrong PKCE verifier     | the client is told the sign-in code is invalid             |
      | calls a tool using its refresh token as the access token      | the client is told to sign in, with the resource metadata  |
      | calls a tool with an access token signed by another key       | the client is told to sign in, with the resource metadata  |

  #---------------------------------------------------------------------------
  # TSM006: Connecting a Client — Hostile and Malformed Client Input
  #---------------------------------------------------------------------------

  # Not an emulator scenario: the published-identity fetch timeout must be covered by a unit-level test of the fetch guard (added with TS009).
  @TS009 @errorPath @status_pending
  Scenario Outline: A published identity that <problem> is refused before consent and no registration is created
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And a client's published identity URL <problem>
    When the client starts sign-in using that published identity URL as its client identity
    Then the client is told its client identity is invalid
    And the owner is never shown a consent page for the client
    And no registration is stored for the client

    Examples:
      | problem                                                                   |
      | has a host that is a private network address                              |
      | has a host that is a link-local address                                   |
      | redirects to another address on the emulator's Hosting                    |
      | serves an identity document larger than the bridge accepts                |
      | serves an identity document that declares a different client identity     |

  @TS010 @errorPath @status_pending
  Scenario: Self-registrations beyond the cap are refused and existing registrations are untouched
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    And clients have already registered themselves up to the bridge's self-registration cap
    When another client tries to register itself
    Then the client is told registration is refused
    And no registration is stored for that client
    And every registration stored before the attempt is unchanged
    And a client that registered before the cap was reached can still connect and call the identity tool as the owner

  @TS011 @edgePath @status_pending
  Scenario Outline: A client sending <input> gets a clean sign-in error and the bridge keeps serving
    Given the bridge is running on the emulator suite behind its public address
    And the owner's account exists and is enabled
    When a client <action> with <input>
    Then the client is told <error>, not that the bridge failed
    And a well-formed client can then connect and call the identity tool as the owner

    Examples:
      | input                                                  | action                              | error                            |
      | a published-identity client id that is not a valid URL | starts sign-in                      | its client identity is invalid   |
      | client credentials that cannot be decoded              | exchanges a sign-in code for tokens | its client authentication failed |
