// The send history: the outbox is the history, so this reads it and keeps nothing of its own. Each entry carries its
// text and requesting app (and editing app), never a raw client_id. A read only: nothing here writes or logs.
import type { Query } from 'firebase-admin/firestore';
import { requestingApps, type RequestingApp } from './connected-apps.js';
import { db } from './firebase.js';
import { editorsOf, outboxDocument, sendStatusOf, type SendStatus } from './outbox-store.js';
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
  const apps = await requestingApps(db, [...page.map(creatorOf), ...editorsOf(page)]);
  const sends = page.map((stored) => ({ ...sendStatusOf(stored, apps), text: stored.get('text') as string, requestedBy: apps.get(creatorOf(stored)) as RequestingApp }));
  return { sends, hasMore: docs.length > limit };
}
