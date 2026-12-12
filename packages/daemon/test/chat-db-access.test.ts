// chat.db that can't be opened fails with the file system's code, so the log can say why (no Full Disk Access, or no
// chat.db), where node:sqlite alone says only "unable to open database file".
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { ChatDb } from '../src/chat-db.js';
import { isNoFullDiskAccess, messagesFailureCause } from '../src/logger.js';

function openFailure(path: string): unknown {
  try {
    new ChatDb(path).close();
  } catch (error) {
    return error;
  }
  throw new Error('chat.db opened');
}

test('an unreadable chat.db fails as no Full Disk Access, and a missing one as not found', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-db-'));
  const unreadable = join(dir, 'chat.db');
  writeFileSync(unreadable, '');
  chmodSync(unreadable, 0o000);
  onTestFinished(() => chmodSync(unreadable, 0o600));

  const refused = openFailure(unreadable);
  expect(isNoFullDiskAccess(refused)).toBe(true);
  expect(messagesFailureCause(refused)).toMatch(/^no Full Disk Access/);
  expect(messagesFailureCause(openFailure(join(dir, 'missing.db')))).toMatch(/^chat\.db was not found/);
});
