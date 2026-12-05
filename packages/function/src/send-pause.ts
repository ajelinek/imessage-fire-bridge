// F019: the global pause of every send, kept in system/settings' data (D03): sendsPaused (true while paused; missing
// counts as not paused) and sendsPausedAt (when the pause began; null while not paused). Only the Mac app sets it
// (settings.setSendsPaused), merged into data with its other fields kept; pausing again keeps the first sendsPausedAt.
// Any client reads it (settings.sendsPaused; agents through the MCP tool sending_paused). The claim (outbox-store.ts)
// reads it in its own transaction with sendsPausedIn. Nothing here logs.
import { FieldValue, Timestamp, type DocumentSnapshot } from 'firebase-admin/firestore';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { settingsDocument } from './message-store.js';

/** Whether sending is paused, and since when (ISO, UTC; null while not paused). */
export type SendPauseView = { sendsPaused: boolean; pausedAt: string | null };

const PAUSED = 'data.sendsPaused';
const PAUSED_AT = 'data.sendsPausedAt';

/** Whether these settings pause every send: only data.sendsPaused true does; missing settings or field do not. */
export function sendsPausedIn(settings: DocumentSnapshot | undefined): boolean {
  return settings?.get(PAUSED) === true;
}

/** Whether sending is paused now, and since when. */
export async function sendPause(): Promise<SendPauseView> {
  return viewOf(await settingsDocument().get());
}

/**
 * Pauses or resumes every send, merged into system/settings' data with its other fields kept: a new pause starts now, a
 * pause already in place keeps its pausedAt, and resuming clears it. What the pause is then.
 */
export function setSendPause(paused: boolean): Promise<SendPauseView> {
  return db.runTransaction(async (transaction) => {
    const settings = await transaction.get(settingsDocument());
    const already = sendsPausedIn(settings);
    if (paused === already) return viewOf(settings);
    const pausedAt = paused ? Timestamp.now() : null;
    transaction.set(settingsDocument(), { data: { sendsPaused: paused, sendsPausedAt: pausedAt }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { sendsPaused: paused, pausedAt: isoOf(pausedAt) };
  });
}

// The pause as these settings hold it; a pausedAt only while paused.
function viewOf(settings: DocumentSnapshot): SendPauseView {
  const sendsPaused = sendsPausedIn(settings);
  const pausedAt: unknown = settings.get(PAUSED_AT);
  return { sendsPaused, pausedAt: sendsPaused && pausedAt instanceof Timestamp ? isoOf(pausedAt) : null };
}
