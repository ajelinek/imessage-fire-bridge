// Which bridge the app talks to, fixed per build (adapted from the spike's lib.ts): the emulator build points
// at the Hosting emulator and the Auth and Firestore emulators; the production build at the Hosting domain.
import { PROJECT_ID } from '../../function/src/web-config.js';

export type BuildTarget = 'emulator' | 'prod';
export type BridgeTarget = {
  /** The bridge's public address (Hosting): OAuth discovery, the base-URL audience, and /firebase-token. */
  baseUrl: URL;
  /** Emulator builds only: where the Firebase client SDK connects instead of production. */
  emulators?: { authUrl: string; firestore: { host: string; port: number } };
};

const EMULATORS = { authUrl: 'http://127.0.0.1:9099', firestore: { host: '127.0.0.1', port: 8080 } };
const PUBLIC_BASE_URL: Record<BuildTarget, string> = { emulator: 'http://127.0.0.1:5002', prod: `https://${PROJECT_ID}.web.app` };

export function bridgeTarget(target: BuildTarget): BridgeTarget {
  if (target === 'prod') return { baseUrl: new URL(PUBLIC_BASE_URL.prod) };
  return { baseUrl: new URL(process.env['PUBLIC_URL'] ?? PUBLIC_BASE_URL.emulator), emulators: EMULATORS };
}
