// Shared by the spike CLIs and tests: environment selection, Firebase client init, owner sign-in.
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createTRPCClient, httpLink } from '@trpc/client';
import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithCustomToken,
  type Auth,
} from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import type { AppRouter } from '../functions/router.js';
import { FIREBASE_CDN_VERSION, PROJECT_ID, WEB_CONFIG } from '../functions/web-config.js';

export type Env = 'emulator' | 'prod';
export type Client = { app: FirebaseApp; auth: Auth; db: Firestore };

/** Fixed owner UID in the auth emulator. */
export const EMULATOR_OWNER_UID = 'spike-owner';

const AUTH_EMULATOR_URL = 'http://127.0.0.1:9099';
const FIRESTORE_EMULATOR = { host: '127.0.0.1', port: 8080 };
const EMULATOR_FN_URL = `http://127.0.0.1:5001/${PROJECT_ID}/us-central1/api`;
const PROD_FN_URL = `https://us-central1-${PROJECT_ID}.cloudfunctions.net/api`;
const PUBLIC_BASE_URL: Record<Env, string> = { emulator: 'http://127.0.0.1:5002', prod: `https://${PROJECT_ID}.web.app` };
const EMULATOR_OWNER_GOOGLE = { sub: 'spike-owner-google', email: 'owner@spike.test', email_verified: true };

export function toEnv(value: string | undefined): Env {
  if (value === undefined || value === 'emulator') return 'emulator';
  if (value === 'prod') return 'prod';
  throw new Error(`--env must be emulator or prod, got "${value}"`);
}

/** F001: the Hosting domain that fronts the function (OAuth discovery, /mcp, /firebase-token). */
export function publicBaseUrl(env: Env): URL {
  return new URL(process.env['PUBLIC_URL'] ?? PUBLIC_BASE_URL[env]);
}

export function initClient(env: Env, name: string): Client {
  const app = initializeApp(WEB_CONFIG, name);
  const auth = getAuth(app);
  const db = getFirestore(app, 'bridge');
  if (env === 'emulator') {
    connectAuthEmulator(auth, AUTH_EMULATOR_URL, { disableWarnings: true });
    connectFirestoreEmulator(db, FIRESTORE_EMULATOR.host, FIRESTORE_EMULATOR.port);
  }
  return { app, auth, db };
}

/** Returns a Firebase ID token for the owner's Google account (the bootstrap credential). */
export async function getOwnerIdToken(env: Env, auth: Auth): Promise<string> {
  if (env === 'prod') return browserGoogleSignIn();
  await ensureEmulatorOwner();
  const credential = GoogleAuthProvider.credential(JSON.stringify(EMULATOR_OWNER_GOOGLE));
  return (await signInWithCredential(auth, credential)).user.getIdToken();
}

export function createApi(env: Env, getIdToken: () => Promise<string>) {
  const url = `${process.env['FN_URL'] ?? (env === 'emulator' ? EMULATOR_FN_URL : PROD_FN_URL)}/trpc`;
  return createTRPCClient<AppRouter>({
    links: [httpLink({ url, headers: async () => ({ authorization: `Bearer ${await getIdToken()}` }) })],
  });
}

export type Api = ReturnType<typeof createApi>;

/** Google sign-in -> auth.token -> signInWithCustomToken, so the client carries the owner claim. */
export async function ownerSession(env: Env): Promise<Client & { api: Api }> {
  const client = initClient(env, 'owner');
  const bootstrapToken = await getOwnerIdToken(env, client.auth);
  const api = createApi(env, async () => (client.auth.currentUser ? client.auth.currentUser.getIdToken() : bootstrapToken));
  const { customToken } = await api.auth.token.query();
  await signInWithCustomToken(client.auth, customToken);
  return { ...client, api };
}

// The auth emulator gives IdP users random UIDs, so pre-create the owner with a fixed UID and a
// linked google.com identity; the fake Google credential then signs in as that user.
async function ensureEmulatorOwner(): Promise<void> {
  const url = `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:batchCreate`;
  const { sub, email } = EMULATOR_OWNER_GOOGLE;
  const users = [{ localId: EMULATOR_OWNER_UID, email, emailVerified: true, providerUserInfo: [{ providerId: 'google.com', rawId: sub, email }] }];
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    body: JSON.stringify({ users }),
  });
  if (!response.ok) throw new Error(`auth emulator batchCreate failed: ${response.status}`);
}

// Serves a one-button page on localhost (an authorized domain by default) that runs the Firebase
// JS SDK Google popup and POSTs the resulting Firebase ID token back to this process.
function browserGoogleSignIn(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'text/html' }).end(signInPage());
        return;
      }
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        res.writeHead(200).end('ok');
        server.close();
        resolve(body);
      });
    });
    server.on('error', reject);
    server.listen(0, 'localhost', () => {
      const address = server.address();
      const url = `http://localhost:${typeof address === 'object' && address ? address.port : 0}/`;
      console.log(`Opening ${url} for Google sign-in`);
      execFile('open', [url]);
    });
  });
}

function signInPage(): string {
  const cdn = `https://www.gstatic.com/firebasejs/${FIREBASE_CDN_VERSION}`;
  return `<!doctype html><meta charset="utf-8"><title>Spike sign-in</title>
<button id="go">Sign in with Google</button><p id="status"></p>
<script type="module">
import { initializeApp } from '${cdn}/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup } from '${cdn}/firebase-auth.js';
const auth = getAuth(initializeApp(${JSON.stringify(WEB_CONFIG)}));
document.getElementById('go').onclick = async () => {
  const { user } = await signInWithPopup(auth, new GoogleAuthProvider());
  await fetch('/', { method: 'POST', body: await user.getIdToken() });
  document.getElementById('status').textContent = 'Signed in as ' + user.uid + '. You can close this tab.';
};
</script>`;
}
