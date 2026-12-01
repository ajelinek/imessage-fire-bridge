// The owner's connected apps (F004), as the Mac app's menu lists them: every `oauthClients` record of a finished,
// unrevoked sign-in used within the refresh-token lifetime. Only the ConnectedApp fields leave the bridge, never a
// client's registration, secret hash, redirect URIs or identity URL. The collection is single-owner and small, so
// it is read whole and filtered here, with no index.
import type { DocumentSnapshot, Firestore, Timestamp } from 'firebase-admin/firestore';
import type { ConnectedApp } from './api-contract.js';
import { clientRef, clientsCollection } from './oauth/clients.js';
import { REFRESH_TTL_SECONDS } from './oauth.js';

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

// A finished sign-in has no expireAt (absent, not past: a pending registration's expireAt is cleared at its first
// code exchange) and no revokedAt. Connected is the latest consent (lastSeenAt; a registration from before F004
// has only createdAt), and last used falls back to it.
function listedApp(record: DocumentSnapshot, callerId: string): ConnectedApp | undefined {
  if (record.get('expireAt') !== undefined || record.get('revokedAt') !== undefined) return undefined;
  const connectedAt = millis(record, 'lastSeenAt') ?? millis(record, 'createdAt');
  if (connectedAt === undefined) return undefined;
  const name = record.get('clientName') as unknown;
  return {
    id: record.id,
    name: typeof name === 'string' ? name : null,
    lastUsedAt: millis(record, 'lastUsedAt') ?? connectedAt,
    connectedAt,
    isThisCaller: record.id === callerId,
  };
}

function millis(record: DocumentSnapshot, field: string): number | undefined {
  return (record.get(field) as Timestamp | undefined)?.toMillis();
}
