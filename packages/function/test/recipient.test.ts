// F012: the shared contract's recipient rule and text hash (api-contract.ts), the one definition the bridge checks a
// send's recipient with and the Mac app matches its sent chat.db row with. These need no emulator.
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { normalizeRecipient, textHash } from '../src/api-contract.js';

test.each([
  { to: '(555) 123-4567', handle: '+15551234567' },
  { to: '555.123.4567', handle: '+15551234567' },
  { to: '1 555 123 4567', handle: '+15551234567' },
  { to: '+44 20 7946 0958', handle: '+442079460958' },
  { to: '  Jane.Doe@Example.COM ', handle: 'jane.doe@example.com' },
])('$to is the handle $handle @TS001 @TS002 @happyPath', ({ to, handle }) => {
  expect(normalizeRecipient(to)).toEqual({ kind: 'handle', handle });
});

test.each(['iMessage;+;chat-soccer', 'SMS;-;+15551234567', 'RCS;-;+15551234567', 'any;-;jane@example.com'])(
  '%s is a chat @TS002 @happyPath',
  (chatGuid) => {
    expect(normalizeRecipient(chatGuid)).toEqual({ kind: 'chat', chatGuid });
  },
);

test.each(['not-a-number', 'a@b', 'a@@b.com', 'jane doe@example.com', '12345', '+1234567', '+1234567890123456', '555-123-45678', 'iMessage;+;with/slash', 'Mail;-;x', ''])(
  '%j is not a recipient @TS002 @errorPath',
  (to) => {
    expect(normalizeRecipient(to)).toEqual({ kind: 'invalid' });
  },
);

test('textHash is the lowercase hex SHA-256 of the UTF-8 text @TS001', async () => {
  for (const text of ['Running 10 min late', 'Café ☕ 🎉', '']) {
    expect(await textHash(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'));
  }
});
