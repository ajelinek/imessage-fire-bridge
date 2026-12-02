// The API contract the Mac app and the bridge share (D04 versioning). A dependency-free leaf module: the
// daemon compiles it into its own build, so it must import nothing. The REST calls and /trpc share the check.
export const API_VERSION = 4;
// The header a tRPC call (/trpc) carries the app's API version in: its body is the procedure's input.
export const API_VERSION_HEADER = 'x-bridge-api-version';
// How the bridge refuses an app call (/firebase-token, /connected-apps, /connected-apps/revoke, /trpc) whose API
// version is not the bridge's, and the app recognizes it.
export const INCOMPATIBLE_API_VERSION_STATUS = 409;
export const INCOMPATIBLE_API_VERSION_ERROR = 'incompatible_api_version';
// The longest message text the bridge stores, in UTF-16 code units (String.length); the app stores a longer one with
// text null.
export const MAX_TEXT_LENGTH = 100_000;
// The longest Messages ID (a document id) the bridge accepts, in UTF-8 bytes (Firestore's own limit on a document id,
// counted by isDocumentId), and the longest handle and tapback emoji (F006), in UTF-16 code units; the app drops a
// tapback beyond these limits rather than send it, withholds an inline reply's link beyond the ID limit, leaves out a
// message whose own Messages ID is beyond it (F007), and leaves out a sender handle or chat participant beyond the
// handle limit (Q1).
export const MAX_DOCUMENT_ID_LENGTH = 1_500;
export const MAX_HANDLE_LENGTH = 320;
export const MAX_EMOJI_LENGTH = 32;

const UTF8 = new TextEncoder();

/**
 * Whether the bridge takes this as a document id (a Messages ID or chat GUID), as the bridge checks a call's input and
 * the app checks before sending: non-empty, at most MAX_DOCUMENT_ID_LENGTH bytes in UTF-8, and no "/".
 */
export function isDocumentId(id: string): boolean {
  return id.length > 0 && UTF8.encode(id).length <= MAX_DOCUMENT_ID_LENGTH && !id.includes('/');
}
// The longest name (a chat's displayName, a sender's or participant's Contacts name) the bridge accepts, in UTF-16 code
// units, and the most participants a chat carries (far above any group chat's member count); the app cuts a longer
// name and keeps a chat's first participants (Q1).
export const MAX_NAME_LENGTH = 1_000;
export const MAX_PARTICIPANTS = 200;
// One call carries at most this many messages and chats (D02: chunks of up to 200), so its batch stays under 400
// writes.
export const MAX_MESSAGES_PER_CALL = 200;

/** Whether an app on `appVersion` can talk to a bridge on `bridgeVersion`, and if not, which side to update. */
export type ApiVersionVerdict = 'compatible' | 'update-app' | 'redeploy-bridge';

export function compareApiVersions(appVersion: number, bridgeVersion: number): ApiVersionVerdict {
  if (appVersion === bridgeVersion) return 'compatible';
  return appVersion < bridgeVersion ? 'update-app' : 'redeploy-bridge';
}

/** One app the owner has connected, as GET /connected-apps lists it (F004): times are epoch milliseconds. */
export type ConnectedApp = {
  /** The app's opaque record id: the 64-hex SHA-256 of its client_id. */
  id: string;
  name: string | null;
  lastUsedAt: number;
  connectedAt: number;
  /** Whether this is the app that asked for the list. */
  isThisCaller: boolean;
};
