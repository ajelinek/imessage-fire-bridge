// F012: the shared contract's recipient rule and text hash (api-contract.ts), the one definition the bridge checks a
// send's recipient with and the Mac app matches its sent chat.db row with. These need no emulator. F025 TS008 (tagged
// @F025-TS008): a phone number typed without its country code is read in a region (US by default, as before). F018
// (tagged @F018-match): the trusted-person match rule, the one the bridge labels senders and checks askedBy with.
import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { handlesMatch, isPhoneRegion, normalizeRecipient, PHONE_REGIONS, textHash } from '../src/api-contract.js';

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

test.each([
  { region: 'US', to: '(555) 123-4567', handle: '+15551234567' },
  { region: 'US', to: '1 555 123 4567', handle: '+15551234567' },
  { region: 'CA', to: '416 555 0100', handle: '+14165550100' },
  { region: 'GB', to: '07700 900123', handle: '+447700900123' },
  { region: 'GB', to: '7700 900123', handle: '+447700900123' },
  { region: 'DE', to: '030 1234567', handle: '+49301234567' },
  { region: 'IT', to: '06 1234 5678', handle: '+390612345678' },
  { region: 'AU', to: '0412 345 678', handle: '+61412345678' },
  { region: 'GB', to: '+1 415 555 0100', handle: '+14155550100' },
  { region: 'US', to: '0044 7700 900123', handle: '+447700900123' },
  { region: 'GB', to: '0044 7700 900123', handle: '+447700900123' },
  { region: 'JP', to: '0044 7700 900123', handle: '+447700900123' },
] as const)('$to read in $region is the handle $handle @F025-TS008 @happyPath', ({ region, to, handle }) => {
  expect(normalizeRecipient(to, region)).toEqual({ kind: 'handle', handle });
});

test.each([
  { region: 'US', to: '07700 900123' },
  { region: 'GB', to: '0123' },
  { region: 'GB', to: '07700 900123 456 789' },
  { region: 'DE', to: '00 1234' },
  { region: 'IT', to: 'not-a-number' },
] as const)('$to read in $region is not a recipient @F025-TS008 @errorPath', ({ region, to }) => {
  expect(normalizeRecipient(to, region)).toEqual({ kind: 'invalid' });
});

test('a chat GUID and an email read the same in every region @F025-TS008', () => {
  expect(normalizeRecipient('iMessage;+;chat-soccer', 'GB')).toEqual({ kind: 'chat', chatGuid: 'iMessage;+;chat-soccer' });
  expect(normalizeRecipient(' Jane@Example.com', 'DE')).toEqual({ kind: 'handle', handle: 'jane@example.com' });
});

test('the supported regions have unique codes and 1-3 digit calling codes, and an unknown code is not one @F025-TS008', () => {
  const codes = PHONE_REGIONS.map(({ code }) => code);
  expect(new Set(codes).size).toBe(codes.length);
  expect(codes).toEqual(expect.arrayContaining(['US', 'CA', 'GB', 'DE', 'IT', 'AU']));
  for (const { code, callingCode, trunkPrefix } of PHONE_REGIONS) {
    expect(code).toMatch(/^[A-Z]{2}$/);
    expect(callingCode).toMatch(/^\d{1,3}$/);
    expect(trunkPrefix).toMatch(/^\d?$/);
    expect(isPhoneRegion(code)).toBe(true);
  }
  for (const value of ['XX', 'us', '', 1, undefined]) expect(isPhoneRegion(value)).toBe(false);
});

test.each([
  { a: '+15551234567', b: '5551234567' },
  { a: '+15551234567', b: '(555) 123-4567' },
  { a: '+15551234567', b: '+1 555 123 4567' },
  { a: '+442079460958', b: '020 7946 0958' },
  { a: 'jane@example.com', b: ' Jane@Example.COM ' },
])('$a and $b are the same person @F018-match @happyPath', ({ a, b }) => {
  expect(handlesMatch(a, b)).toBe(true);
  expect(handlesMatch(b, a)).toBe(true);
});

test.each([
  { a: '+12079460958', b: '+44 20 7946 0958', why: 'other country codes, the same last 10 digits' },
  { a: '+15551234567', b: '+15559876543', why: 'other numbers' },
  { a: '+15551234567', b: 'jane@example.com', why: 'a phone number and an email' },
  { a: 'jane@example.com', b: 'jane@example.org', why: 'other emails' },
  { a: '+15551234567', b: 'no digits', why: 'a handle with no digits' },
])('$a and $b are not the same person: $why @F018-match @errorPath', ({ a, b }) => {
  expect(handlesMatch(a, b)).toBe(false);
  expect(handlesMatch(b, a)).toBe(false);
});
