// The owner's connected apps: finished, unrevoked sign-ins used within the refresh-token lifetime, and the apps named on sends.
// Only ConnectedApp/RequestingApp fields leave the bridge: never a registration, secret hash, redirect URIs or raw client_id.
// The collection is single-owner and small, so it is read whole and filtered here, with no index.
import { FieldValue, type DocumentSnapshot, type Firestore, type Timestamp } from 'firebase-admin/firestore';
import type { ConnectedApp } from './api-contract.js';
import { clientRef, clientsCollection } from './oauth/clients.js';
import { REFRESH_TTL_SECONDS, tokenVersionOf } from './oauth.js';

/** The app that requested a send, by the record id Connected Apps uses; name is null when it gave none or has no record. */
export type RequestingApp = { id: string; name: string | null; revoked: boolean };

/** Stands in for a request's app when the request names none (a malformed record), so one such row never fails a list. */
export const UNKNOWN_APP: RequestingApp = { id: 'unknown', name: null, revoked: false };

/** The requesting apps keyed by client_id, read in one call; an id that is not a string is skipped. */
export async function requestingApps(db: Firestore, clientIds: readonly unknown[]): Promise<Map<string, RequestingApp>> {
  const distinct = [...new Set(clientIds.filter((clientId): clientId is string => typeof clientId === 'string'))];
  if (distinct.length === 0) return new Map();
  const records = await db.getAll(...distinct.map((clientId) => clientRef(db, clientId)));
  return new Map(records.map((record, at) => [distinct[at] as string, { id: record.id, name: clientNameOf(record), revoked: record.get('revokedAt') !== undefined }]));
}

/** The app that made this request, from requestingApps' answer; UNKNOWN_APP when it names none. */
export function creatorAppOf(stored: DocumentSnapshot, apps: ReadonlyMap<string, RequestingApp>): RequestingApp {
  return apps.get(stored.get('createdBy') as string) ?? UNKNOWN_APP;
}

/** The listed apps, with the caller's own entry marked. */
export async function connectedApps(db: Firestore, callerClientId: string, nowMs = Date.now()): Promise<ConnectedApp[]> {
  const callerId = clientRef(db, callerClientId).id;
  const usedSinceMs = nowMs - REFRESH_TTL_SECONDS * 1_000;
  const { docs } = await clientsCollection(db).get();
  return docs.flatMap((record) => {
    const app = listedApp(record, callerId);
    return app && app.lastUsedAt >= usedSinceMs ? [app] : [];
  });
}

/**
 * Bumps the record's token version, so every token it holds is refused at once, and stamps revokedAt to drop it from the list.
 * Never creates a record: undefined when there is none.
 */
export async function revokeConnectedApp(db: Firestore, id: string): Promise<{ clientId: string | undefined } | undefined> {
  const ref = clientsCollection(db).doc(id);
  return db.runTransaction(async (transaction) => {
    const record = await transaction.get(ref);
    if (!record.exists) return undefined;
    transaction.update(ref, { tokenVersion: tokenVersionOf(record) + 1, revokedAt: FieldValue.serverTimestamp() });
    return { clientId: record.get('clientId') as string | undefined };
  });
}

// A finished sign-in has no expireAt (cleared at its first code exchange) and no revokedAt. Connected is the latest
// consent (lastSeenAt; older registrations have only createdAt), and last used falls back to it.
function listedApp(record: DocumentSnapshot, callerId: string): ConnectedApp | undefined {
  if (record.get('expireAt') !== undefined || record.get('revokedAt') !== undefined) return undefined;
  const connectedAt = millis(record, 'lastSeenAt') ?? millis(record, 'createdAt');
  if (connectedAt === undefined) return undefined;
  return {
    id: record.id,
    name: clientNameOf(record),
    lastUsedAt: millis(record, 'lastUsedAt') ?? connectedAt,
    connectedAt,
    isThisCaller: record.id === callerId,
  };
}

function clientNameOf(record: DocumentSnapshot): string | null {
  const name: unknown = record.get('clientName');
  return typeof name === 'string' ? name : null;
}

function millis(record: DocumentSnapshot, field: string): number | undefined {
  return (record.get(field) as Timestamp | undefined)?.toMillis();
}
