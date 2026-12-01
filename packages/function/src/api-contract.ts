// The API contract the Mac app and the bridge share (D04 versioning). A dependency-free leaf module: the
// daemon compiles it into its own build, so it must import nothing. tRPC middleware reuses the check later.
export const API_VERSION = 1;
// How the bridge's /firebase-token refuses an app whose API version is not the bridge's, and the app recognizes it.
export const INCOMPATIBLE_API_VERSION_STATUS = 409;
export const INCOMPATIBLE_API_VERSION_ERROR = 'incompatible_api_version';

/** Whether an app on `appVersion` can talk to a bridge on `bridgeVersion`, and if not, which side to update. */
export type ApiVersionVerdict = 'compatible' | 'update-app' | 'redeploy-bridge';

export function compareApiVersions(appVersion: number, bridgeVersion: number): ApiVersionVerdict {
  if (appVersion === bridgeVersion) return 'compatible';
  return appVersion < bridgeVersion ? 'update-app' : 'redeploy-bridge';
}
