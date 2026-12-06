// The owner's connected apps (F004), as the Mac app's Connected Apps panel lists them (apps.list): every `oauthClients`
// record of a finished, unrevoked sign-in used within the refresh-token lifetime. Only the ConnectedApp fields leave
// the bridge, never a client's registration, secret hash, redirect URIs or identity URL. The collection is single-owner
// and small, so it is read whole and filtered here, with no index. Revoking one signs it out of the bridge everywhere
// at once. F021: the send history (and the pending-sends list) names the app that requested each send (requestingApps)
// by the same record id, its name and whether it is revoked, read by the record ids of a page's creators at once; the
// raw client_id never leaves either.
import { FieldValue, type DocumentSnapshot, type Firestore, type Timestamp } from 'firebase-admin/firestore';
import type { ConnectedApp } from './api-contract.js';
import { clientRef, clientsCollection } from './oauth/clients.js';
import { REFRESH_TTL_SECONDS, tokenVersionOf } from './oauth.js';

/**
 * The app that requested a send (F021), as the send history names it: the record id its Connected Apps entry and revoke
 * use, its client name (null when it gave none or has no record), and whether it has been revoked.
 */
export type RequestingApp = { id: string; name: string | null; revoked: boolean };

/** The apps that requested sends, by each distinct client_id given, read in one call; one with no record has its record's id. */
export async function requestingApps(db: Firestore, clientIds: readonly string[]): Promise<Map<string, RequestingApp>> {
  const distinct = [...new Set(clientIds)];
  if (distinct.length === 0) return new Map();
  const records = await db.getAll(...distinct.map((clientId) => clientRef(db, clientId)));
  return new Map(records.map((record, at) => [distinct[at] as string, { id: record.id, name: clientNameOf(record), revoked: record.get('revokedAt') !== undefined }]));
}

/** The apps listed for the app with this client_id, which is marked as the caller. */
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
 * Revokes the app listed under this id: one update moves its record to the next token version, so every token it holds
 * is refused from now on, and stamps revokedAt, which drops it from the list. Revoking a revoked app revokes it again.
 * Never creates a record: undefined when there is none. Gives the revoked registration's client_id (absent when the record holds none).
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

// A finished sign-in has no expireAt (absent, not past: a pending registration's expireAt is cleared at its first
// code exchange) and no revokedAt. Connected is the latest consent (lastSeenAt; a registration from before F004
// has only createdAt), and last used falls back to it.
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

// The name the client registered with, or null for none.
function clientNameOf(record: DocumentSnapshot): string | null {
  const name: unknown = record.get('clientName');
  return typeof name === 'string' ? name : null;
}

function millis(record: DocumentSnapshot, field: string): number | undefined {
  return (record.get(field) as Timestamp | undefined)?.toMillis();
}
