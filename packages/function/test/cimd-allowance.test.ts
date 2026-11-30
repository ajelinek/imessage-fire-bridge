// F002 @TS002 support: which client ids count as published identity URLs (CIMD). Prod is https-only;
// the Functions emulator also accepts http on exactly the bridge's own public origin (the Hosting emulator).
import { expect, test } from 'vitest';
import { isCimdClientId } from '../src/oauth/clients.js';

const BASE_URL = new URL('http://127.0.0.1:5002');
const EMULATOR_ENV = { FUNCTIONS_EMULATOR: 'true' };
const IDENTITY_URL = 'http://127.0.0.1:5002/emulator-test/client.json';

test('accepts an http identity URL on exactly the public origin under the Functions emulator', () => {
  expect(isCimdClientId(IDENTITY_URL, BASE_URL, EMULATOR_ENV)).toBe(true);
});

test('refuses the same http identity URL outside the Functions emulator', () => {
  expect(isCimdClientId(IDENTITY_URL, BASE_URL, {})).toBe(false);
});

test('refuses an http identity URL on another loopback port under the Functions emulator', () => {
  expect(isCimdClientId('http://127.0.0.1:5001/emulator-test/client.json', BASE_URL, EMULATOR_ENV)).toBe(false);
});

test('refuses an http identity URL on another loopback host under the Functions emulator', () => {
  expect(isCimdClientId('http://localhost:5002/emulator-test/client.json', BASE_URL, EMULATOR_ENV)).toBe(false);
});

test('still recognises https identity URLs outside the Functions emulator', () => {
  expect(isCimdClientId('https://client.example/identity.json', BASE_URL, {})).toBe(true);
});

test('treats a self-registered client id as not an identity URL under the Functions emulator', () => {
  expect(isCimdClientId('6f1c3a5e-0b7d-4d2a-9a43-2f0e8e1b7c11', BASE_URL, EMULATOR_ENV)).toBe(false);
});

test('refuses an http identity URL whose port only starts with the public port under the Functions emulator', () => {
  expect(isCimdClientId('http://127.0.0.1:50021/x', BASE_URL, EMULATOR_ENV)).toBe(false);
});

test('refuses an http identity URL on a host that only starts with the public host under the Functions emulator', () => {
  expect(isCimdClientId('http://127.0.0.1:5002.evil.test/x', BASE_URL, EMULATOR_ENV)).toBe(false);
});

test('refuses an http identity URL with user info before the public host under the Functions emulator', () => {
  expect(isCimdClientId('http://127.0.0.1:5002@evil.test/x', BASE_URL, EMULATOR_ENV)).toBe(false);
});
