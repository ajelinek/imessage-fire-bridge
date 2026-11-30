// The live, read-only link (adapted from the spike's oauth-daemon, listen.ts and echo-app listen()): trade the
// bridge access token at /firebase-token for a custom token carrying the owner claim, sign in to Firebase with
// it, keep the open outbox items in memory as they change, and report each change in order. Outbox `to` and
// `text` are never logged.
import { randomUUID } from 'node:crypto';
import type { FetchLike } from '@modelcontextprotocol/client';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import { connectAuthEmulator, getAuth, signInWithCustomToken, signOut, type Auth } from 'firebase/auth';
import {
  collection,
  connectFirestoreEmulator,
  getFirestore,
  onSnapshot,
  query,
  where,
  type DocumentData,
  type Firestore,
  type QuerySnapshot,
} from 'firebase/firestore';
import { API_VERSION } from '../../function/src/api-contract.js';
import { WEB_CONFIG } from '../../function/src/web-config.js';
import type { BridgeTarget } from './bridge.js';
import type { Logger } from './logger.js';

export type Link = {
  auth: Auth;
  /** Open outbox items by id, kept current by the listener. */
  outbox: Map<string, DocumentData>;
  /** Ends the outbox listener, then the Firebase sign-in, and deletes the link's Firebase app. */
  close(): Promise<void>;
};
/** One change to the open outbox items, in snapshot order: no `to` or `text`, so listeners can log it as is. */
export type OutboxChange = { id: string; type: 'added' | 'modified' | 'removed'; status: string };
export type LinkOptions = {
  bridge: BridgeTarget;
  accessToken: string;
  logger: Logger;
  onChange: (change: OutboxChange) => void;
  /** The fetch for the call to the bridge's /firebase-token (Firebase's own traffic does not use it); the global fetch when omitted. */
  fetch?: FetchLike;
};
type OutboxState = { outbox: Map<string, DocumentData>; onChange: LinkOptions['onChange'] };

// Items the Mac may still have to act on (D03 outbox statuses).
const OPEN_STATUSES = ['scheduled', 'queued', 'retry_wait', 'claimed', 'sending'];
// The database id the bridge's rules and function use (firebase.json firestore[0].database).
const DATABASE_ID = 'bridge';

/** Opens the link; resolves once the outbox listener has delivered its first snapshot. */
export async function openLink({ bridge, accessToken, logger, onChange, fetch: bridgeFetch }: LinkOptions): Promise<Link> {
  const customToken = await firebaseToken(bridge.baseUrl, accessToken, bridgeFetch);
  const app = initializeApp(WEB_CONFIG, `bridge-link-${randomUUID()}`);
  try {
    const { auth, db } = connect(app, bridge);
    const { user } = await signInWithCustomToken(auth, customToken);
    logger.info(`signed in to Firebase as ${user.uid}`);
    const outbox = new Map<string, DocumentData>();
    const unsubscribe = await listen(db, { outbox, onChange }, logger);
    return {
      auth,
      outbox,
      close: async () => {
        unsubscribe();
        await signOut(auth);
        await deleteApp(app);
      },
    };
  } catch (error) {
    await deleteApp(app);
    throw error;
  }
}

async function firebaseToken(baseUrl: URL, accessToken: string, bridgeFetch: FetchLike = fetch): Promise<string> {
  const response = await bridgeFetch(new URL('/firebase-token', baseUrl), {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ apiVersion: API_VERSION }),
  });
  if (!response.ok) throw new Error(`/firebase-token refused: HTTP ${response.status}`);
  return ((await response.json()) as { customToken: string }).customToken;
}

function connect(app: FirebaseApp, { emulators }: BridgeTarget): { auth: Auth; db: Firestore } {
  const auth = getAuth(app);
  const db = getFirestore(app, DATABASE_ID);
  if (emulators) {
    connectAuthEmulator(auth, emulators.authUrl, { disableWarnings: true });
    connectFirestoreEmulator(db, emulators.firestore.host, emulators.firestore.port);
  }
  return { auth, db };
}

function listen(db: Firestore, state: OutboxState, logger: Logger): Promise<() => void> {
  // A promise settles once: later snapshots and errors only update the map or the log.
  return new Promise((resolve, reject) => {
    const unsubscribe = onSnapshot(
      query(collection(db, 'outbox'), where('status', 'in', OPEN_STATUSES)),
      (snapshot) => {
        applyChanges(state, snapshot);
        logger.info(`outbox snapshot: ${state.outbox.size} open, ${snapshot.docChanges().length} changes`);
        resolve(unsubscribe);
      },
      (error) => {
        logger.error(`outbox listener error: ${error.code}`);
        reject(error);
      },
    );
  });
}

function applyChanges({ outbox, onChange }: OutboxState, snapshot: QuerySnapshot): void {
  for (const { type, doc } of snapshot.docChanges()) {
    if (type === 'removed') outbox.delete(doc.id);
    else outbox.set(doc.id, doc.data());
    onChange({ id: doc.id, type, status: String(doc.get('status')) });
  }
}
