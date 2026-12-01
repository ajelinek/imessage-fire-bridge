// The live, read-only link (adapted from the spike's oauth-daemon, listen.ts and echo-app listen()): trade the
// bridge access token at /firebase-token for a custom token carrying the owner claim, sign in to Firebase with
// it, keep the open outbox items in memory as they change, and report each change in order. Outbox `to` and
// `text` are never logged. callBridge is also the app's bridge-call seam (GET with the apiVersion query, POST with
// a JSON body); its refusals are ApiVersionMismatchError and BridgeRefusalError, which isRefusal recognizes. trpc.ts
// makes the app's /trpc calls through the same BridgeCallOptions.fetch and reuses bridgeRefusal.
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
import {
  API_VERSION,
  INCOMPATIBLE_API_VERSION_ERROR,
  INCOMPATIBLE_API_VERSION_STATUS,
} from '../../function/src/api-contract.js';
import { BRIDGE_DATABASE_ID, WEB_CONFIG } from '../../function/src/web-config.js';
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
  /**
   * The fetch for the app's calls to the bridge (/firebase-token, the connected-apps list and revoke, and /trpc's
   * sync.pushMessages through trpc.ts; Firebase's own traffic does not use it); the global fetch when omitted.
   */
  fetch?: FetchLike;
  /** The API version the app tells the bridge it speaks (D04); the shared API_VERSION when omitted, as production does. */
  apiVersion?: number;
};
type OutboxState = { outbox: Map<string, DocumentData>; onChange: LinkOptions['onChange'] };
/** The body of the bridge's INCOMPATIBLE_API_VERSION_STATUS answer; `apiVersion` is the bridge's. */
type IncompatibleApiVersionBody = { error?: unknown; apiVersion?: unknown };

/** The bridge refused a call because the app's API version is not the bridge's (D04); it names both. */
export class ApiVersionMismatchError extends Error {
  constructor(
    readonly appVersion: number,
    readonly bridgeVersion: number,
  ) {
    super(`the bridge speaks another API version: app API v${appVersion}, bridge API v${bridgeVersion}`);
    this.name = 'ApiVersionMismatchError';
  }
}

/** The bridge refused the app's call to this path with this HTTP status, for any reason but another API version. */
export class BridgeRefusalError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`${path} refused: HTTP ${status}`);
    this.name = 'BridgeRefusalError';
  }
}

/** Whether this error is the bridge's refusal of a call (the two classes above), as bridgeRefusal builds it. */
export function isRefusal(error: unknown): error is BridgeRefusalError | ApiVersionMismatchError {
  return error instanceof BridgeRefusalError || error instanceof ApiVersionMismatchError;
}

// Items the Mac may still have to act on (D03 outbox statuses).
const OPEN_STATUSES = ['scheduled', 'queued', 'retry_wait', 'claimed', 'sending'];

/**
 * Opens the link; resolves once the outbox listener has delivered its first snapshot. Rejects with an
 * ApiVersionMismatchError, before any Firebase sign-in, when the bridge speaks another API version.
 */
export async function openLink(options: LinkOptions): Promise<Link> {
  const { bridge, logger, onChange } = options;
  const customToken = await firebaseToken(options);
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

async function firebaseToken(options: LinkOptions): Promise<string> {
  const response = await callBridge(options, '/firebase-token', {});
  return ((await response.json()) as { customToken: string }).customToken;
}

/** The LinkOptions a bridge call takes. */
export type BridgeCallOptions = Pick<LinkOptions, 'bridge' | 'accessToken' | 'fetch' | 'apiVersion'>;

/**
 * Calls the bridge at this path with the app's access token and API version: a GET carries the version in its query,
 * and a call with fields is a POST carrying them and the version as JSON. Rejects with the bridge's refusal.
 */
export async function callBridge(
  { bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: BridgeCallOptions,
  path: string,
  fields?: Record<string, unknown>,
): Promise<Response> {
  const url = new URL(path, bridge.baseUrl);
  const authorization = `Bearer ${accessToken}`;
  if (fields === undefined) url.searchParams.set('apiVersion', String(apiVersion));
  const init: RequestInit =
    fields === undefined
      ? { headers: { authorization } }
      : { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ apiVersion, ...fields }) };
  const response = await bridgeFetch(url, init);
  if (!response.ok) throw await bridgeRefusal(response, apiVersion, path);
  return response;
}

/**
 * Why the bridge refused the app's call to this path: an API-version mismatch names the bridge's version; any other
 * refusal, only its HTTP status.
 */
export async function bridgeRefusal(response: Response, appVersion: number, path: string): Promise<ApiVersionMismatchError | BridgeRefusalError> {
  if (response.status === INCOMPATIBLE_API_VERSION_STATUS) {
    // A body that is not JSON is no mismatch; its parse error is dropped, since it would quote the body.
    const body = (await response.json().catch(() => undefined)) as IncompatibleApiVersionBody | undefined;
    if (body?.error === INCOMPATIBLE_API_VERSION_ERROR && typeof body.apiVersion === 'number') {
      return new ApiVersionMismatchError(appVersion, body.apiVersion);
    }
  }
  return new BridgeRefusalError(path, response.status);
}

function connect(app: FirebaseApp, { emulators }: BridgeTarget): { auth: Auth; db: Firestore } {
  const auth = getAuth(app);
  const db = getFirestore(app, BRIDGE_DATABASE_ID);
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
