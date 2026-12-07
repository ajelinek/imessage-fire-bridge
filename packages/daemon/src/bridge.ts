// Which bridge the app talks to, fixed per build: the local emulators, or the production Hosting domain.
import { PROJECT_ID } from '../../function/src/web-config.js';

export type BuildTarget = 'emulator' | 'prod';
export type BridgeTarget = {
  /** The bridge's public address (Hosting): OAuth discovery, the base-URL audience, and /firebase-token. */
  baseUrl: URL;
  /** Emulator builds only. */
  emulators?: { authUrl: string; firestore: { host: string; port: number } };
};

/** Written at the packaged app's app path by scripts/build-app.mjs. */
export const BRIDGE_CONFIG_FILE = 'bridge-config.json';

const EMULATORS = { authUrl: 'http://127.0.0.1:9099', firestore: { host: '127.0.0.1', port: 8080 } };
const PUBLIC_BASE_URL: Record<BuildTarget, string> = { emulator: 'http://127.0.0.1:5002', prod: `https://${PROJECT_ID}.web.app` };

export function bridgeTarget(target: BuildTarget): BridgeTarget {
  if (target === 'prod') return { baseUrl: new URL(PUBLIC_BASE_URL.prod) };
  return { baseUrl: new URL(process.env['PUBLIC_URL'] ?? PUBLIC_BASE_URL.emulator), emulators: EMULATORS };
}

/** The URL serializes as its href. */
export function bridgeConfigJson(target: BridgeTarget): string {
  return `${JSON.stringify(target, null, 2)}\n`;
}

export function parseBridgeConfig(json: string): BridgeTarget {
  const config = JSON.parse(json) as Omit<BridgeTarget, 'baseUrl'> & { baseUrl: string };
  return { ...config, baseUrl: new URL(config.baseUrl) };
}
