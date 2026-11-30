// Read-only chat.db structure probe. Prints structure only: never text, attributedBody, handle ids,
// chat names or full GUIDs.
// Usage: tsx src/scripts/mac/chatdb-probe.ts            (chat GUID prefix report)
//        tsx src/scripts/mac/chatdb-probe.ts --watch    (change-column and tapback watch, 1s poll)
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const CHANGE_COLUMNS = ['date_edited', 'date_retracted', 'date_delivered', 'date_read'] as const;
type MessageRow = Record<(typeof CHANGE_COLUMNS)[number], number | null> & {
  ROWID: number;
  associated_message_type: number | null;
  associated_message_guid: string | null;
};

const { values } = parseArgs({ options: { watch: { type: 'boolean', default: false } } });
const db = new DatabaseSync(join(homedir(), 'Library/Messages/chat.db'), { readOnly: true });

if (values.watch) watch();
else guidReport();

function guidReport(): void {
  const counts = new Map<string, number>();
  for (const row of db.prepare('SELECT guid, style FROM chat').all() as { guid: string; style: number }[]) {
    const parts = row.guid.split(';');
    const prefix = parts.length >= 3 ? parts.slice(0, 2).join(';') : '<unrecognized>';
    const key = `prefix=${prefix} style=${row.style}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, total] of counts) console.log(`${key} count=${total}`);
}

function watch(): void {
  const columns = ['ROWID', 'associated_message_type', 'associated_message_guid', ...CHANGE_COLUMNS].join(', ');
  const latest = db.prepare(`SELECT ${columns} FROM message ORDER BY ROWID DESC LIMIT 50`);
  const known = new Map<number, MessageRow>();
  for (const row of latest.all() as MessageRow[]) known.set(row.ROWID, row);
  console.log(`watching the last ${known.size} messages; edit, unsend, deliver, read or react to a test message`);

  setInterval(() => {
    for (const row of latest.all() as MessageRow[]) {
      const previous = known.get(row.ROWID);
      if (previous) reportChanges(previous, row);
      else reportNewRow(row);
      known.set(row.ROWID, row);
    }
  }, 1000);
}

function reportChanges(previous: MessageRow, current: MessageRow): void {
  for (const column of CHANGE_COLUMNS) {
    if (previous[column] !== current[column]) {
      console.log(`${new Date().toISOString()} ROWID=${current.ROWID} ${column}: ${previous[column]} -> ${current[column]}`);
    }
  }
}

function reportNewRow(row: MessageRow): void {
  if (!row.associated_message_type) {
    console.log(`${new Date().toISOString()} new ROWID=${row.ROWID}`);
    return;
  }
  const target = tapbackTarget(row.associated_message_guid);
  console.log(
    `${new Date().toISOString()} new tapback ROWID=${row.ROWID} associated_message_type=${row.associated_message_type} ` +
      `guid_shape=${target.shape} target_ROWID=${target.rowId ?? 'unresolved'}`,
  );
}

// associated_message_guid looks like 'p:0/<message guid>' or 'bp:<message guid>'; report the shape
// with the GUID masked, plus the target ROWID when the GUID resolves.
function tapbackTarget(associatedGuid: string | null): { shape: string; rowId: number | undefined } {
  if (!associatedGuid) return { shape: 'null', rowId: undefined };
  const match = associatedGuid.match(/^([a-z]+:(?:\d+\/)?)?(.*)$/);
  const prefix = match?.[1] ?? '';
  const guid = match?.[2] ?? '';
  const target = db.prepare('SELECT ROWID FROM message WHERE guid = ?').get(guid) as { ROWID: number } | undefined;
  return { shape: `${prefix}<GUID>`, rowId: target?.ROWID };
}
