// The cost and lock-down policies the one-command deploy (scripts/deploy.mjs) applies to the project.
// One source of truth: the deploy reads it, and test/deploy.test.ts checks it against what src/oauth.ts writes.
export const DEPLOY_POLICIES = Object.freeze({
  /** Firestore database the bridge's collections live in. */
  firestoreDatabase: 'bridge',
  /**
   * Firestore TTL: used single-use code markers, and self-registrations that never completed a sign-in,
   * are deleted once their `expireAt` passes (src/oauth/clients.ts sets a registration's; src/oauth.ts sets a
   * code marker's and clears a registration's once it completes a sign-in).
   */
  ttl: [
    { collectionGroup: 'oauthCodes', field: 'expireAt' },
    { collectionGroup: 'oauthClients', field: 'expireAt' },
  ],
  /** Auth project config: no one can create an account; the owner's user is added by hand (spike/SETUP.md). */
  authConfig: { disabledUserSignup: true },
  /** Days Artifact Registry keeps old function container images. */
  artifactCleanupDays: 1,
});
