// The Mac's Messages database (chat.db), read-only with the built-in node:sqlite, as the spike's chatdb-probe reads it:
// the highest ROWID, the message rows after a ROWID in ROWID order with their chat and sender handle, and each chat's
// participants. Times become epoch milliseconds here. Nothing here logs: a node:sqlite error message can quote row
// data, so callers log only its class.
import { DatabaseSync } from 'node:sqlite';

/** One message row, joined to its chat (null fields when it has no chat link yet) and its handle. */
export type ChatDbRow = {
  rowid: number;
  guid: string;
  text: string | null;
  /** The archived NSAttributedString Messages writes alongside, or instead of, the text column. */
  attributedBody: Uint8Array | null;
  isFromMe: number;
  /** handle.id of message.handle_id; for the owner's own messages Messages still sets the other person's. */
  handle: string | null;
  service: string | null;
  /** Non-zero when the message has an attachment (message.cache_has_attachments). */
  hasAttachments: number;
  sentAt: number | null;
  deliveredAt: number | null;
  readAt: number | null;
  error: number;
  /** Non-zero for system rows (renames, member changes, group photos). */
  itemType: number;
  /** Non-zero for tapbacks and other rows attached to another message. */
  associatedMessageType: number;
  chatId: number | null;
  chatGuid: string | null;
  chatStyle: number | null;
  chatService: string | null;
  chatName: string | null;
};

// chat.db's dates: nanoseconds from 2001-01-01, or seconds in older rows (values below 10^12); 0 is unset.
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const SECONDS_BELOW = 1_000_000_000_000;
const NS_PER_MS = 1_000_000;

// Converted in SQL, so the nanosecond values (beyond a JS number's exact range) never reach JavaScript.
function epochMs(column: string): string {
  return `CASE WHEN ${column} IS NULL OR ${column} = 0 THEN NULL WHEN ${column} < ${SECONDS_BELOW} THEN ${column} * 1000 + ${APPLE_EPOCH_MS}
    ELSE ${column} / ${NS_PER_MS} + ${APPLE_EPOCH_MS} END`;
}

// A message linked to several chats is filed under the first.
const ROWS_AFTER = `
  SELECT m.ROWID AS rowid, m.guid AS guid, m.text AS text, m.attributedBody AS attributedBody, m.is_from_me AS isFromMe, h.id AS handle, m.service AS service, m.cache_has_attachments AS hasAttachments,
    ${epochMs('m.date')} AS sentAt, ${epochMs('m.date_delivered')} AS deliveredAt, ${epochMs('m.date_read')} AS readAt,
    m.error AS error, m.item_type AS itemType, m.associated_message_type AS associatedMessageType,
    c.ROWID AS chatId, c.guid AS chatGuid, c.style AS chatStyle, c.service_name AS chatService, c.display_name AS chatName
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat c ON c.ROWID = (SELECT j.chat_id FROM chat_message_join j WHERE j.message_id = m.ROWID ORDER BY j.chat_id LIMIT 1)
  WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`;
const PARTICIPANTS = 'SELECT h.id AS handle FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.ROWID';

/** chat.db opened read-only; close it after each pass. */
export class ChatDb {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
  }

  /** The highest message ROWID, or 0 when there are no messages. */
  maxRowid(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS rowid FROM message').get() as { rowid: number };
    return row.rowid;
  }

  /** Up to `limit` message rows with ROWID above `watermark`, in ROWID order. */
  rowsAfter(watermark: number, limit: number): ChatDbRow[] {
    return this.db.prepare(ROWS_AFTER).all(watermark, limit) as ChatDbRow[];
  }

  /** The handles (handle.id) linked to this chat, in handle order. */
  participants(chatId: number): string[] {
    return (this.db.prepare(PARTICIPANTS).all(chatId) as { handle: string }[]).map(({ handle }) => handle);
  }

  close(): void {
    this.db.close();
  }
}
