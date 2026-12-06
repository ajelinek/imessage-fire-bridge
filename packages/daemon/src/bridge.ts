// Which bridge the app talks to, fixed per build (adapted from the spike's lib.ts): the emulator build points
// at the Hosting emulator and the Auth and Firestore emulators; the production build at the Hosting domain. F024: each
// build also stamps its own id (build-info.json), so the app can tell a rebuild, which macOS sees as a new signature.
import { PROJECT_ID } from '../../function/src/web-config.js';

export type BuildTarget = 'emulator' | 'prod';
export type BridgeTarget = {
  /** The bridge's public address (Hosting): OAuth discovery, the base-URL audience, and /firebase-token. */
  baseUrl: URL;
  /** Emulator builds only: where the Firebase client SDK connects instead of production. */
  emulators?: { authUrl: string; firestore: { host: string; port: number } };
};

/** The build-time bridge config's file, at the packaged app's app path (scripts/build-app.mjs writes it). */
export const BRIDGE_CONFIG_FILE = 'bridge-config.json';

const EMULATORS = { authUrl: 'http://127.0.0.1:9099', firestore: { host: '127.0.0.1', port: 8080 } };
const PUBLIC_BASE_URL: Record<BuildTarget, string> = { emulator: 'http://127.0.0.1:5002', prod: `https://${PROJECT_ID}.web.app` };

export function bridgeTarget(target: BuildTarget): BridgeTarget {
  if (target === 'prod') return { baseUrl: new URL(PUBLIC_BASE_URL.prod) };
  return { baseUrl: new URL(process.env['PUBLIC_URL'] ?? PUBLIC_BASE_URL.emulator), emulators: EMULATORS };
}

/** The bridge config a build fixes into the app: the target resolved at build time, as JSON (URL serializes as its href). */
export function bridgeConfigJson(target: BridgeTarget): string {
  return `${JSON.stringify(target, null, 2)}\n`;
}

/** The bridge the packaged app talks to, read back from its build-time config (bridgeConfigJson). */
export function parseBridgeConfig(json: string): BridgeTarget {
  const config = JSON.parse(json) as Omit<BridgeTarget, 'baseUrl'> & { baseUrl: string };
  return { ...config, baseUrl: new URL(config.baseUrl) };
}

/** The build-info file beside the bridge config (F024), holding the id each build stamps (scripts/build-app.mjs). */
export const BUILD_INFO_FILE = 'build-info.json';

/** The build info a build fixes into the app: its id, as JSON. */
export function buildInfoJson(buildId: string): string {
  return `${JSON.stringify({ buildId })}\n`;
}

/** The build id read back from the build info (buildInfoJson); undefined when it holds none. */
export function parseBuildId(json: string): string | undefined {
  const { buildId } = JSON.parse(json) as { buildId?: unknown };
  return typeof buildId === 'string' && buildId !== '' ? buildId : undefined;
}
