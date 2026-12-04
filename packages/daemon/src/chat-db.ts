// The Mac's Messages database (chat.db), read-only with the built-in node:sqlite, as the spike's chatdb-probe reads it:
// the highest ROWID (and, F007, the highest ever issued, and a row's Messages ID), the message rows after a ROWID in
// ROWID order with their chat and sender handle, each chat's participants, and (F006) the message rows changed (edited,
// unsent, delivered or read) since a time, in change-time order, and the newest change time, and (F008) the attachments
// of a set of message rows, in one statement, and (F012) a handle's one-to-one chat and the owner's rows sent since a time
// in a chat or in a handle's chats. Times become epoch milliseconds here. Nothing here logs: a node:sqlite
// error message can quote row data, so callers log only its class.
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
  /** When the message was last edited (message.date_edited); null when it never was. */
  editedAt: number | null;
  /** When the message was unsent with a retract time (message.date_retracted); null when it has none. */
  retractedAt: number | null;
  /** The newest of the change columns (date_edited, date_retracted, date_delivered, date_read), epoch ms; 0 for none. */
  changedAt: number;
  error: number;
  /** Non-zero for system rows (renames, member changes, group photos). */
  itemType: number;
  /** Non-zero for tapbacks and other rows attached to another message. */
  associatedMessageType: number;
  /** The Messages ID of the message a tapback is attached to, as Messages writes it (with any part prefix). */
  associatedMessageGuid: string | null;
  /** An emoji tapback's emoji (message.associated_message_emoji). */
  associatedMessageEmoji: string | null;
  /** The Messages ID of the message an inline reply answers (message.thread_originator_guid); never reply_to_guid. */
  replyToGuid: string | null;
  chatId: number | null;
  chatGuid: string | null;
  chatStyle: number | null;
  chatService: string | null;
  chatName: string | null;
};
/**
 * One attachment of a message row (F008): its Messages attachment ID, its file's path (attachment.filename, which may
 * start with "~"; null while none is known), MIME type and name (transfer_name), each null when chat.db has none.
 */
export type ChatDbAttachment = { guid: string; path: string | null; mimeType: string | null; name: string | null };
/** Where a change scan has read up to: the change time and ROWID of the last row read (rows after it come next). */
export type ChangePosition = { changedAt: number; rowid: number };

// chat.db's dates: nanoseconds from 2001-01-01, or seconds in older rows (values below 10^12); 0 is unset.
const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1);
const SECONDS_BELOW = 1_000_000_000_000;
const NS_PER_MS = 1_000_000;

// Converted in SQL, so the nanosecond values (beyond a JS number's exact range) never reach JavaScript.
function epochMs(column: string): string {
  return `CASE WHEN ${column} IS NULL OR ${column} = 0 THEN NULL WHEN ${column} < ${SECONDS_BELOW} THEN ${column} * 1000 + ${APPLE_EPOCH_MS}
    ELSE ${column} / ${NS_PER_MS} + ${APPLE_EPOCH_MS} END`;
}

// The statements that read message rows, built for the columns this chat.db's message table has: a column an older
// macOS's chat.db lacks (F006's date_edited, date_retracted, associated_message_emoji, thread_originator_guid) reads as
// NULL, and a change column it lacks marks no change; with no change column, nothing is ever read as changed.
type RowStatements = { rowsAfter: string; sentRowsSince: string; changedRows?: string; maxChangedAt?: string };
const ROW_FROM = `
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat c ON c.ROWID = (SELECT j.chat_id FROM chat_message_join j WHERE j.message_id = m.ROWID ORDER BY j.chat_id LIMIT 1)`;
// The columns whose time marks a change to a message row already read (F006): an edit, an unsend, and its delivered and
// read receipts.
const CHANGE_COLUMNS = ['date_edited', 'date_retracted', 'date_delivered', 'date_read'];

function rowStatements(columns: ReadonlySet<string>): RowStatements {
  const optional = (name: string): string => (columns.has(name) ? `m.${name}` : 'NULL');
  const changeColumns = CHANGE_COLUMNS.filter((name) => columns.has(name));
  // A row's change time: the newest of its change columns, 0 when none is set (the scalar MAX of two or more values;
  // COALESCE, because the scalar MAX of any NULL is NULL).
  const changedAt = changeColumns.length === 0 ? '0' : `MAX(0, ${changeColumns.map((name) => `COALESCE(${epochMs(`m.${name}`)}, 0)`).join(', ')})`;
  // A message row as ChatDbRow reads it; a message linked to several chats is filed under the first.
  const rowColumns = `
  m.ROWID AS rowid, m.guid AS guid, m.text AS text, m.attributedBody AS attributedBody, m.is_from_me AS isFromMe, h.id AS handle, m.service AS service, m.cache_has_attachments AS hasAttachments,
    ${epochMs('m.date')} AS sentAt, ${epochMs('m.date_delivered')} AS deliveredAt, ${epochMs('m.date_read')} AS readAt, ${epochMs(optional('date_edited'))} AS editedAt,
    ${epochMs(optional('date_retracted'))} AS retractedAt, m.error AS error, m.item_type AS itemType, m.associated_message_type AS associatedMessageType,
    m.associated_message_guid AS associatedMessageGuid, ${optional('associated_message_emoji')} AS associatedMessageEmoji,
    ${optional('thread_originator_guid')} AS replyToGuid, c.ROWID AS chatId, c.guid AS chatGuid, c.style AS chatStyle, c.service_name AS chatService, c.display_name AS chatName,
    ${changedAt} AS changedAt`;
  const rowsAfter = `SELECT ${rowColumns} ${ROW_FROM} WHERE m.ROWID > ? ORDER BY m.ROWID LIMIT ?`;
  // The owner's rows (F012) sent at or after a time in the chat with a GUID, or in any chat with a handle, newest first.
  const sentRowsSince = `SELECT ${rowColumns} ${ROW_FROM}
  WHERE m.ROWID IN (SELECT j.message_id FROM chat_message_join j JOIN chat t ON t.ROWID = j.chat_id
    WHERE t.guid = ? OR t.ROWID IN (SELECT hj.chat_id FROM chat_handle_join hj JOIN handle th ON th.ROWID = hj.handle_id WHERE th.id = ? COLLATE NOCASE))
  AND m.is_from_me = 1 AND ${epochMs('m.date')} >= ?
  ORDER BY m.ROWID DESC`;
  if (changeColumns.length === 0) return { rowsAfter, sentRowsSince };
  // The real messages (no system rows or tapbacks) at or below the watermark changed after a position, in change-time
  // order, ties by ROWID.
  const changedRows = `SELECT ${rowColumns} ${ROW_FROM}
  WHERE m.ROWID <= ? AND m.item_type = 0 AND m.associated_message_type = 0 AND (${changedAt} > ? OR (${changedAt} = ? AND m.ROWID > ?))
  ORDER BY changedAt, m.ROWID LIMIT ?`;
  return { rowsAfter, sentRowsSince, changedRows, maxChangedAt: `SELECT MAX(${changedAt}) AS changedAt FROM message m` };
}
// The attachments of a set of message rows (F008), passed as one JSON array of ROWIDs, by message, in attachment order;
// a row Messages hides (hide_attachment, a column an older chat.db lacks) or a link preview (its transfer name ends
// ".pluginPayloadAttachment") is left out.
function attachmentsStatement(columns: ReadonlySet<string>): string {
  const shown = columns.has('hide_attachment') ? 'AND COALESCE(a.hide_attachment, 0) = 0' : '';
  return `SELECT j.message_id AS rowid, a.guid AS guid, a.filename AS path, a.mime_type AS mimeType, a.transfer_name AS name
  FROM message_attachment_join j JOIN attachment a ON a.ROWID = j.attachment_id
  WHERE j.message_id IN (SELECT value FROM json_each(?)) ${shown} AND (a.transfer_name IS NULL OR a.transfer_name NOT LIKE '%.pluginPayloadAttachment')
  ORDER BY j.message_id, a.ROWID`;
}
const ATTACHMENT_TABLES = "SELECT COUNT(*) AS tables FROM sqlite_master WHERE type = 'table' AND name IN ('attachment', 'message_attachment_join')";
// A handle's one-to-one chat (F012): a chat whose only participant it is, its iMessage chat first, then the oldest.
const ONE_TO_ONE_CHAT = `SELECT c.guid AS guid FROM chat c
  JOIN chat_handle_join j ON j.chat_id = c.ROWID JOIN handle h ON h.ROWID = j.handle_id
  WHERE h.id = ?1 COLLATE NOCASE AND (?2 IS NULL OR c.service_name = ?2)
    AND (SELECT COUNT(*) FROM chat_handle_join k WHERE k.chat_id = c.ROWID) = 1
  ORDER BY c.service_name = 'iMessage' DESC, c.ROWID LIMIT 1`;
const PARTICIPANTS = 'SELECT h.id AS handle FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id WHERE j.chat_id = ? ORDER BY h.ROWID';

/** chat.db opened read-only; close it after each pass. */
export class ChatDb {
  private readonly db: DatabaseSync;
  private readonly statements: RowStatements;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { readOnly: true });
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('message')").all() as { name: string }[];
    this.statements = rowStatements(new Set(columns.map(({ name }) => name)));
  }

  /** The highest message ROWID, or 0 when there are no messages. */
  maxRowid(): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(ROWID), 0) AS rowid FROM message').get() as { rowid: number };
    return row.rowid;
  }

  /**
   * The highest message ROWID chat.db has ever issued: the message table's sqlite_sequence value (F007), which, unlike
   * the highest ROWID, never falls when the newest rows are deleted; undefined when it has none.
   */
  sequence(): number | undefined {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get() === undefined) return undefined;
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'message'").get() as { seq: number } | undefined;
    return row?.seq;
  }

  /** The Messages ID of the message row with this ROWID (F007), or undefined when there is none. */
  guidAt(rowid: number): string | undefined {
    return (this.db.prepare('SELECT guid FROM message WHERE ROWID = ?').get(rowid) as { guid: string } | undefined)?.guid;
  }

  /** Up to `limit` message rows with ROWID above `watermark`, in ROWID order. */
  rowsAfter(watermark: number, limit: number): ChatDbRow[] {
    return this.db.prepare(this.statements.rowsAfter).all(watermark, limit) as ChatDbRow[];
  }

  /**
   * Up to `limit` real messages with ROWID at or below `watermark` changed after this position (a later change time,
   * or the same one and a higher ROWID), in change-time order, ties by ROWID.
   */
  changedRows(after: ChangePosition, watermark: number, limit: number): ChatDbRow[] {
    const { changedRows } = this.statements;
    if (changedRows === undefined) return [];
    return this.db.prepare(changedRows).all(watermark, after.changedAt, after.changedAt, after.rowid, limit) as ChatDbRow[];
  }

  /** The newest change time of any message, or null when none has changed. */
  maxChangedAt(): number | null {
    const { maxChangedAt } = this.statements;
    if (maxChangedAt === undefined) return null;
    const row = this.db.prepare(maxChangedAt).get() as { changedAt: number | null };
    return row.changedAt || null;
  }

  /**
   * The attachments of these message rows (F008), by ROWID, each row's in attachment order; none for a row with none,
   * and none at all when this chat.db has no attachment tables.
   */
  attachments(rowids: readonly number[]): Map<number, ChatDbAttachment[]> {
    const byRow = new Map<number, ChatDbAttachment[]>();
    if (rowids.length === 0 || (this.db.prepare(ATTACHMENT_TABLES).get() as { tables: number }).tables < 2) return byRow;
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('attachment')").all() as { name: string }[];
    const rows = this.db.prepare(attachmentsStatement(new Set(columns.map(({ name }) => name)))).all(JSON.stringify(rowids)) as (ChatDbAttachment & { rowid: number })[];
    for (const { rowid, ...attachment } of rows) byRow.set(rowid, [...(byRow.get(rowid) ?? []), attachment]);
    return byRow;
  }

  /** The handles (handle.id) linked to this chat, in handle order. */
  participants(chatId: number): string[] {
    return (this.db.prepare(PARTICIPANTS).all(chatId) as { handle: string }[]).map(({ handle }) => handle);
  }

  /**
   * The GUID of this handle's one-to-one chat (F012; its iMessage chat first), or only its chat on `service` (F014),
   * or undefined when it has none.
   */
  oneToOneChat(handle: string, service?: string): string | undefined {
    return (this.db.prepare(ONE_TO_ONE_CHAT).get(handle, service ?? null) as { guid: string } | undefined)?.guid;
  }

  /**
   * The owner's message rows (F012) sent at or after `sinceMs` in the chat with `chatGuid`, or in any chat with `handle`,
   * newest first.
   */
  sentRowsSince({ chatGuid = null, handle = null }: { chatGuid?: string | null; handle?: string | null }, sinceMs: number): ChatDbRow[] {
    return this.db.prepare(this.statements.sentRowsSince).all(chatGuid, handle, sinceMs) as ChatDbRow[];
  }

  close(): void {
    this.db.close();
  }
}
