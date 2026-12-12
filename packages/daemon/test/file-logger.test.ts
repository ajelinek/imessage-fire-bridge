// The packaged app's log file: every line lands with its level, a full file is moved aside, and an unwritable path
// never throws into the caller.
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { fileLogger, isNoFullDiskAccess, messagesFailureCause } from '../src/logger.js';

function quietConsole(): void {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
}

test('info and error lines are appended with their level, in a folder made for them', () => {
  quietConsole();
  const path = join(mkdtempSync(join(tmpdir(), 'bridge-log-')), 'Logs', 'bridge.log');
  const logger = fileLogger(path);
  logger.info('linked');
  logger.error('sync failed: HTTP 500');
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT\S+ INFO linked$/);
  expect(lines[1]).toMatch(/^\d{4}-\d\d-\d\dT\S+ ERROR sync failed: HTTP 500$/);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a full log is moved aside before the next line', () => {
  quietConsole();
  const path = join(mkdtempSync(join(tmpdir(), 'bridge-log-')), 'bridge.log');
  const logger = fileLogger(path, 10);
  logger.error('first line, past the cap');
  logger.error('second');
  expect(readFileSync(`${path}.1`, 'utf8')).toContain('first line');
  expect(readFileSync(path, 'utf8')).toContain('second');
  expect(readFileSync(path, 'utf8')).not.toContain('first line');
});

test('an unwritable path still logs to the console and never throws', () => {
  quietConsole();
  const logger = fileLogger('/dev/null/not-a-folder/bridge.log');
  expect(() => logger.error('still shown')).not.toThrow();
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('still shown'));
});

test('a Messages failure names its cause: no Full Disk Access, a missing chat.db, or SQLite\'s fixed text, never the message', () => {
  const failure = (code: string, extra: object = {}) => Object.assign(new Error('row text that must not be logged'), { code, ...extra });
  expect(messagesFailureCause(failure('EPERM'))).toMatch(/^no Full Disk Access, so macOS refused the Messages folder \(EPERM\): turn on Full Disk Access .* System Settings/);
  expect(messagesFailureCause(failure('ENOENT'))).toMatch(/^chat\.db was not found \(ENOENT\)/);
  expect(messagesFailureCause(failure('ERR_SQLITE_ERROR', { errcode: 5, errstr: 'database is locked' }))).toBe('Error (ERR_SQLITE_ERROR: database is locked)');
  expect(messagesFailureCause(new TypeError('row text that must not be logged'))).toBe('TypeError');
  expect([isNoFullDiskAccess(failure('EACCES')), isNoFullDiskAccess(failure('ENOENT')), isNoFullDiskAccess(undefined)]).toEqual([true, false, false]);
});
