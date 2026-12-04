// Mac send-method check, restricted to the owner's own handles (env OWNER_HANDLES, comma list).
// Usage: OWNER_HANDLES=+15550001111,me@example.com \
//        tsx src/scripts/mac/send-check.ts --method chat|participant|url --to <handle> --text <text>
// Text and handle reach osascript as argv (on run argv), never interpolated into the script.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs, promisify } from 'node:util';

const run = promisify(execFile);
const URL_SEND_DELAY_SECONDS = '3';
const SEND_TO_CHAT = `on run argv
  tell application "Messages" to send (item 1 of argv) to chat id (item 2 of argv)
end run`;
const SEND_TO_PARTICIPANT = `on run argv
  tell application "Messages"
    set targetService to 1st account whose service type = iMessage
    send (item 1 of argv) to participant (item 2 of argv) of targetService
  end tell
end run`;
const PRESS_RETURN = `on run argv
  delay (item 1 of argv as number)
  tell application "Messages" to activate
  tell application "System Events" to keystroke return
end run`;

const { values } = parseArgs({
  options: { method: { type: 'string' }, to: { type: 'string' }, text: { type: 'string' } },
});
const { method, to, text } = values;
const ownerHandles = (process.env['OWNER_HANDLES'] ?? '').split(',').map((handle) => handle.trim()).filter(Boolean);
if (!to || !text || !method) throw new Error('usage: send-check.ts --method chat|participant|url --to <handle> --text <text>');
if (!ownerHandles.includes(to)) throw new Error('refusing: --to is not listed in OWNER_HANDLES');

try {
  await send(method, to, text);
  console.log(`method=${method} osascript exit=0`);
} catch (error) {
  const failure = error as { code?: number; stderr?: string; message: string };
  console.log(`method=${method} failed exit=${failure.code ?? 'n/a'} error=${(failure.stderr ?? failure.message).trim()}`);
  process.exitCode = 1;
}

async function send(method: string, to: string, text: string): Promise<void> {
  if (method === 'chat') {
    await run('osascript', ['-e', SEND_TO_CHAT, '--', text, resolveChatGuid(to)]);
  } else if (method === 'participant') {
    await run('osascript', ['-e', SEND_TO_PARTICIPANT, '--', text, to]);
  } else if (method === 'url') {
    await run('open', [`imessage://${encodeURIComponent(to)}?body=${encodeURIComponent(text)}`]);
    await run('osascript', ['-e', PRESS_RETURN, '--', URL_SEND_DELAY_SECONDS]);
  } else {
    throw new Error(`unknown --method ${method}`);
  }
}

// One-to-one chat for the handle; the chat method only works when such a chat already exists.
function resolveChatGuid(handle: string): string {
  const db = new DatabaseSync(join(homedir(), 'Library/Messages/chat.db'), { readOnly: true });
  const row = db
    .prepare(
      `SELECT chat.guid AS guid FROM chat
       JOIN chat_handle_join ON chat_handle_join.chat_id = chat.ROWID
       JOIN handle ON handle.ROWID = chat_handle_join.handle_id
       WHERE handle.id = ? AND chat.style = 45 LIMIT 1`,
    )
    .get(handle) as { guid: string } | undefined;
  db.close();
  if (!row) throw new Error('no existing one-to-one chat for this handle; use --method participant or url');
  console.log('resolved an existing one-to-one chat for the handle');
  return row.guid;
}
