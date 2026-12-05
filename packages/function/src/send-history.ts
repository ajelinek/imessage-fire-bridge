// The send history (F021): the outbox is the history (D03), so this reads it and keeps nothing of its own. Every
// request, newest first by createdAt (its single-field index), a page at a time after the request `before` names. Each
// entry is the request as outbox.status shows it (outbox-store.ts's sendStatusOf: its attempts carry no bodies, D03),
// with its own text (the only text in history, as the pending-sends list shows it) and the app that requested it,
// resolved from oauthClients by its creator (connected-apps.ts: the raw client_id never leaves the bridge). A read only:
// nothing here writes or logs.
import type { Query } from 'firebase-admin/firestore';
import { requestingApps, type RequestingApp } from './connected-apps.js';
import { db } from './firebase.js';
import { outboxDocument, sendStatusOf, type SendStatus } from './outbox-store.js';
import type { SendHistoryInput } from './router.js';

/** One request in the history: where it is (as outbox.status shows it), its own text, and the app that requested it. */
export type HistoryEntry = SendStatus & { text: string; requestedBy: RequestingApp };
/** A page of the history, newest first, and whether older requests follow. */
export type SendHistory = { sends: HistoryEntry[]; hasMore: boolean };

/** A page of at most `limit` requests, newest first, after the request `before`; undefined when `before` names no request. */
export async function sendHistory({ limit, before }: SendHistoryInput): Promise<SendHistory | undefined> {
  let query: Query = db.collection('outbox').orderBy('createdAt', 'desc');
  if (before !== undefined) {
    const start = await outboxDocument(before).get();
    if (!start.exists) return undefined;
    query = query.startAfter(start);
  }
  const { docs } = await query.limit(limit + 1).get();
  const page = docs.slice(0, limit);
  const creatorOf = (stored: (typeof page)[number]) => stored.get('createdBy') as string;
  const apps = await requestingApps(db, page.map(creatorOf));
  const sends = page.map((stored) => ({ ...sendStatusOf(stored), text: stored.get('text') as string, requestedBy: apps.get(creatorOf(stored)) as RequestingApp }));
  return { sends, hasMore: docs.length > limit };
}
