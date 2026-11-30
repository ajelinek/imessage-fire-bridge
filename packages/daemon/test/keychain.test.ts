// The Keychain's line bound: `security -i` reads one command of at most MAX_COMMAND_LINE_BYTES, so a value
// that fits is stored and read back whole, and a larger one is refused before `security` ever starts (a
// split command would run without the test keychain's path, on the login keychain). Test keychain only.
import { expect, test } from 'vitest';
import { bridgeTarget } from '../src/bridge.js';
import { Keychain, MAX_COMMAND_LINE_BYTES } from '../src/keychain.js';
import {
  createTestKeychain,
  deleteTestKeychain,
  lockTestKeychain,
  readAppItem,
  type RecordingRunner,
  recordingRunner,
  type TestKeychain,
} from './support.js';

/** A JSON value for the app's item, as written and as parsed. */
type Value = { text: string; json: { padding: string } };

// The item the app keeps for the emulator bridge, so readAppItem reads it back directly.
const ACCOUNT = bridgeTarget('emulator').baseUrl.host;

test('stores and reads back the largest value whose command fits the security line bound', async () => {
  const keychain = await createTestKeychain();
  try {
    const { value, runner } = await largestFittingValue(keychain);

    await new Keychain({ account: ACCOUNT, path: keychain.path, run: runner.run }).write(value.text);

    // The command (its stdin line, less the newline) is the bound, or one byte short when hex cannot hit it.
    const commandBytes = Buffer.byteLength(runner.inputs.at(-1) ?? '') - 1;
    expect(commandBytes).toBeGreaterThanOrEqual(MAX_COMMAND_LINE_BYTES - 1);
    expect(commandBytes).toBeLessThanOrEqual(MAX_COMMAND_LINE_BYTES);
    expect(await new Keychain({ account: ACCOUNT, path: keychain.path }).read()).toBe(value.text);
    expect(await readAppItem(keychain)).toEqual(value.json);
  } finally {
    await deleteTestKeychain(keychain);
  }
});

test('refuses a value one byte too long without starting security, and keeps the stored value', async () => {
  const keychain = await createTestKeychain();
  try {
    const { value, runner } = await largestFittingValue(keychain);
    const tooLong = { padding: `${value.json.padding}x` };

    const write = new Keychain({ account: ACCOUNT, path: keychain.path, run: runner.run }).write(JSON.stringify(tooLong));

    await expect(write).rejects.toThrow(`security reads at most ${MAX_COMMAND_LINE_BYTES}`);
    expect(runner.commands).toHaveLength(1);
    expect(await readAppItem(keychain)).toEqual({ padding: '' });
  } finally {
    await deleteTestKeychain(keychain);
  }
});

// A locked (or access-denied) keychain must not read as an empty one, or a restart would look like a first
// launch and open the browser to sign in again.
test('refuses to read a locked keychain instead of reporting that it holds no item', async () => {
  const keychain = await createTestKeychain();
  try {
    const item = new Keychain({ account: ACCOUNT, path: keychain.path });
    await item.write(JSON.stringify({ padding: '' }));
    await lockTestKeychain(keychain);

    const read = item.read();

    await expect(read).rejects.toThrow('Keychain read failed');
  } finally {
    await deleteTestKeychain(keychain);
  }
});

/**
 * Stores a minimal value first (the one command the runner has seen), and from the length of that command
 * works out the largest JSON value whose write command still fits the line bound (the value goes in hex, two
 * bytes per byte, so the command lands on the bound or one byte short of it).
 */
async function largestFittingValue(keychain: TestKeychain): Promise<{ value: Value; runner: RecordingRunner }> {
  const runner = recordingRunner();
  const minimal = JSON.stringify({ padding: '' });
  await new Keychain({ account: ACCOUNT, path: keychain.path, run: runner.run }).write(minimal);
  const fixedBytes = Buffer.byteLength(runner.inputs[0] ?? '') - 1 - minimal.length * 2;
  const padding = 'p'.repeat(Math.floor((MAX_COMMAND_LINE_BYTES - fixedBytes) / 2) - minimal.length);
  return { value: { text: JSON.stringify({ padding }), json: { padding } }, runner };
}
