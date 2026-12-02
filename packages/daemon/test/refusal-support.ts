// The refused sync calls' credentials and answers, shared by F005's refused push calls (sync-refusals.test.ts, TS015)
// and F007's refused wipe calls (wipe-refusals.test.ts, TS015): each row names the credential the test's call carries,
// how the test gets it from the tokens it holds, and the answer the bridge gives it. Kept apart from
// sync-call-record.ts, which is near its size limit.
import { expect } from 'vitest';
import { API_VERSION, INCOMPATIBLE_API_VERSION_ERROR, INCOMPATIBLE_API_VERSION_STATUS } from '../../function/src/api-contract.js';
import { clientRecordId, connectWith, expectNotSignedIn, longLivedCopy, ownerIdToken, PUBLIC_BASE_URL, requestRevoke } from '../../function/test/support.js';
import { TEST_TOKEN_LIFETIME_S, type SyncCredential } from './sync-call-record.js';

/**
 * The access tokens a row picks its credential from: the app's test token and Claude Code's (for the bridge's MCP
 * address).
 */
export type HeldTokens = { app: string; claudeCode: string };
/** One refused call's example: the credential the test's call carries, and the answer the bridge gives it. */
export type Refusal = {
  credential: string;
  answer: string;
  credentialFrom: (tokens: HeldTokens) => Promise<SyncCredential>;
  expectAnswer: (response: Response) => Promise<void>;
};

export const BRIDGE_VERSION = String(API_VERSION);
export const NOT_SIGNED_IN = 'not signed in (401)';
export const API_MISMATCH = "an API mismatch (409 incompatible_api_version) naming the bridge's version";

export const notSignedIn = async (response: Response): Promise<void> => expectNotSignedIn(response);

/** The answer is an API mismatch (409 incompatible_api_version) naming the bridge's version. */
export async function apiMismatch(response: Response): Promise<void> {
  expect(response.status).toBe(INCOMPATIBLE_API_VERSION_STATUS);
  expect(await response.json()).toMatchObject({ error: INCOMPATIBLE_API_VERSION_ERROR, apiVersion: API_VERSION });
}

/** Claude Code's access token for the bridge's MCP address, refused as not signed in. */
export const CLAUDE_CODE_REFUSAL: Refusal = {
  credential: "Claude Code's access token for the bridge's MCP address, at the bridge's API version",
  answer: NOT_SIGNED_IN,
  credentialFrom: async ({ claudeCode }) => ({ accessToken: claudeCode, apiVersion: BRIDGE_VERSION }),
  expectAnswer: notSignedIn,
};

/** The access token of an app the owner revoked, refused as not signed in. */
export const REVOKED_APP_REFUSAL: Refusal = {
  credential: "the access token of an app the owner revoked, at the bridge's API version",
  answer: NOT_SIGNED_IN,
  credentialFrom: async ({ app }) => ({ accessToken: await revokedAppToken(app), apiVersion: BRIDGE_VERSION }),
  expectAnswer: notSignedIn,
};

/** The app's test token at an API version one below the bridge's, refused as an API mismatch. */
export const VERSION_BELOW_REFUSAL: Refusal = {
  credential: "the app's test token, at an API version one below the bridge's",
  answer: API_MISMATCH,
  credentialFrom: async ({ app }) => ({ accessToken: app, apiVersion: String(API_VERSION - 1) }),
  expectAnswer: apiMismatch,
};

/**
 * The access token of an app the owner revoked: another app signs in for the bridge's public address, its access token
 * is re-signed to outlast the scenario, and the owner revokes it as the Mac app's menu does (with the app's test
 * token).
 */
async function revokedAppToken(appToken: string): Promise<string> {
  const other = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL);
  const token = await longLivedCopy(other.tokens.access_token, TEST_TOKEN_LIFETIME_S);
  expect((await requestRevoke(appToken, clientRecordId(other.clientId))).status).toBe(200);
  return token;
}
