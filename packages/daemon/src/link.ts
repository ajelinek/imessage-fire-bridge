// The live, read-only link: trades the bridge access token for a Firebase custom token and mirrors the open outbox
// items in memory, reporting each change in order. Privacy: outbox `to` and `text` are never logged. callBridge is
// also the app's bridge-call seam.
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
  OPEN_STATUSES,
} from '../../function/src/api-contract.js';
import { BRIDGE_DATABASE_ID, WEB_CONFIG } from '../../function/src/web-config.js';
import type { BridgeTarget } from './bridge.js';
import type { Logger } from './logger.js';

export type Link = {
  auth: Auth;
  /** Open outbox items by id, kept current by the listener. */
  outbox: Map<string, DocumentData>;
  close(): Promise<void>;
};
/** Carries no `to` or `text`, so listeners can log it as is. */
export type OutboxChange = { id: string; type: 'added' | 'modified' | 'removed'; status: string };
export type LinkOptions = {
  bridge: BridgeTarget;
  accessToken: string;
  logger: Logger;
  onChange: (change: OutboxChange) => void;
  /** For the app's own bridge calls only; Firebase's traffic does not use it. */
  fetch?: FetchLike;
  /** Production omits it and sends the shared API_VERSION. */
  apiVersion?: number;
};
type OutboxState = { outbox: Map<string, DocumentData>; onChange: LinkOptions['onChange'] };
/** `apiVersion` is the bridge's. */
type IncompatibleApiVersionBody = { error?: unknown; apiVersion?: unknown };

/** The bridge refused a call because the app's API version is not the bridge's; it names both. */
export class ApiVersionMismatchError extends Error {
  constructor(
    readonly appVersion: number,
    readonly bridgeVersion: number,
  ) {
    super(`the bridge speaks another API version: app API v${appVersion}, bridge API v${bridgeVersion}`);
    this.name = 'ApiVersionMismatchError';
  }
}

/** Any refusal but another API version. */
export class BridgeRefusalError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
  ) {
    super(`${path} refused: HTTP ${status}`);
    this.name = 'BridgeRefusalError';
  }
}

export function isRefusal(error: unknown): error is BridgeRefusalError | ApiVersionMismatchError {
  return error instanceof BridgeRefusalError || error instanceof ApiVersionMismatchError;
}

/** Resolves after the first outbox snapshot; an API-version mismatch rejects before any Firebase sign-in. */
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

export type BridgeCallOptions = Pick<LinkOptions, 'bridge' | 'accessToken' | 'fetch' | 'apiVersion'>;

/** POSTs the fields plus the app's API version as JSON; rejects with the bridge's refusal. */
export async function callBridge(
  { bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: BridgeCallOptions,
  path: string,
  fields: Record<string, unknown>,
): Promise<Response> {
  const url = new URL(path, bridge.baseUrl);
  const headers = { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  const response = await bridgeFetch(url, { method: 'POST', headers, body: JSON.stringify({ apiVersion, ...fields }) });
  if (!response.ok) throw await bridgeRefusal(response, apiVersion, path);
  return response;
}

/** Shared with trpc.ts. Any refusal but an API-version mismatch names only its HTTP status. */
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
