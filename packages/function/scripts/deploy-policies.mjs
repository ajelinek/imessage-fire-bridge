// The cost and lock-down policies the one-command deploy (scripts/deploy.mjs) applies to the project.
// The deploy reads it, and test/deploy.test.ts checks its expireAt TTL fields against what the two writers
// set: src/oauth.ts (the code marker) and src/oauth/clients.ts (the registration expiry).
export const DEPLOY_POLICIES = Object.freeze({
  /**
   * Firestore TTL: used single-use code markers, and self-registrations that never completed a sign-in,
   * are deleted once their `expireAt` passes (src/oauth/clients.ts sets a registration's; src/oauth.ts sets a
   * code marker's and clears a registration's once it completes a sign-in).
   */
  ttl: [
    { collectionGroup: 'oauthCodes', field: 'expireAt' },
    { collectionGroup: 'oauthClients', field: 'expireAt' },
  ],
  /** Auth project config: no one can create an account; the owner's user is added by hand (docs/SETUP.md step 6). */
  authConfig: { disabledUserSignup: true },
  /** Days Artifact Registry keeps old function container images. */
  artifactCleanupDays: 1,
});
