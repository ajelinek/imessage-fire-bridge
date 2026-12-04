// Owner-run check (F012): sends ONE REAL text through this Mac's Messages, with the same core code the app's sender
// uses (lib/daemon/src/send-core.js, so run it through the package script, which builds first), and confirms it from the
// real chat.db (~/Library/Messages/chat.db, opened read-only). It never talks to the bridge, and the tests never run it.
//
// Usage:
//   pnpm --dir packages/daemon send:real -- --to <handle or chat GUID> --text <text> --yes
//
// --to is a phone number, an email or a chat GUID ("iMessage;-;+15551234567"); a handle with a one-to-one chat in
// chat.db is sent to that chat, any other by the iMessage participant method. Without --yes, or with --to or --text
// missing, it refuses (exit 1) and sends nothing. It prints the method, osascript's result, and the matched message's
// GUID and error column, or no_match when no sent row appears within the grace (60 s). Needs Full Disk Access for
// chat.db and Automation permission for Messages, as the app does.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { textHash } from '../lib/function/src/api-contract.js';
import { ChatDb } from '../lib/daemon/src/chat-db.js';
import { runProcess } from '../lib/daemon/src/keychain.js';
import { parseSendArgs, resolveSendTarget, sendAndConfirm } from '../lib/daemon/src/send-core.js';

const args = parseSendArgs(process.argv.slice(2));
if (!args.ok) {
  console.error(args.error);
  process.exit(1);
}

const chatDb = new ChatDb(join(homedir(), 'Library', 'Messages', 'chat.db'));
try {
  const target = resolveSendTarget(chatDb, args.to);
  console.log(`method=${target.method}`);
  const attempt = await sendAndConfirm(chatDb, runProcess, { ...target, text: args.text, textHash: await textHash(args.text) });
  console.log(attempt.sent.ok ? 'osascript ok' : `osascript failed: ${attempt.sent.error}`);
  if (attempt.sent.ok) console.log(attempt.match === undefined ? 'no_match' : `matched message=${attempt.match.messageGuid} error=${attempt.match.error} service=${attempt.match.service}`);
  if (!attempt.sent.ok || attempt.match === undefined || attempt.match.error !== 0) process.exitCode = 1;
} finally {
  chatDb.close();
}
