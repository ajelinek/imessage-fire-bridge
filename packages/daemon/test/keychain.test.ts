// The Keychain's line bound: `security -i` reads one command of at most MAX_COMMAND_LINE_BYTES, so a value
// that fits is stored and read back whole, and a larger one is refused before `security` ever starts (a
// split command would run without the test keychain's path, on the login keychain). Test keychain only.
import { expect, test } from 'vitest';
import { Keychain, KeychainLockedError, MAX_COMMAND_LINE_BYTES, type ProcessResult, type RunProcess } from '../src/keychain.js';
import {
  APP_KEYCHAIN_ACCOUNT,
  createTestKeychain,
  deleteTestKeychain,
  readAppItem,
  type RecordingRunner,
  recordingRunner,
  type TestKeychain,
} from './support.js';

/** A JSON value for the app's item, as written and as parsed. */
type Value = { text: string; json: { padding: string } };

// What `security` reports when it may not ask the owner to unlock a locked keychain: errSecInteractionNotAllowed
// (-25308) exits with its low byte, 36 (as errSecItemNotFound, -25300, exits 44), and prints the error's message.
// The message is that OSStatus's text; the call-name prefix before it is illustrative, not captured from a real run.
const LOCKED_KEYCHAIN_REFUSAL: ProcessResult = {
  status: 36,
  stdout: '',
  stderr: 'security: SecKeychainSearchCopyNext: User interaction is not allowed.',
};
// What only `security` printed, on stdout and stderr, for a failure the app does not tell apart (exit 1 stands for
// any such). The app logs a Keychain error's message, so the message must quote neither: the output can hold the
// item's value. The call name is illustrative.
const SECURITY_OUTPUT_MARKER = 'SECURITY-OUTPUT-MARKER';
const UNCLAIMED_FAILURE: ProcessResult = {
  status: 1,
  stdout: SECURITY_OUTPUT_MARKER,
  stderr: `security: SecKeychainItemCopyContent: ${SECURITY_OUTPUT_MARKER}`,
};
/** The item calls that can fail with `security`'s output in hand. */
const ITEM_CALLS: { call: string; attempt: (item: Keychain) => Promise<unknown> }[] = [
  { call: 'read', attempt: (item) => item.read() },
  { call: 'write', attempt: (item) => item.write('{}') },
  { call: 'delete', attempt: (item) => item.delete() },
];

test('stores and reads back the largest value whose command fits the security line bound', async () => {
  const keychain = await createTestKeychain();
  try {
    const { value, runner } = await largestFittingValue(keychain);

    await new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path, run: runner.run }).write(value.text);

    // The command (its stdin line, less the newline) is the bound, or one byte short when hex cannot hit it.
    const commandBytes = Buffer.byteLength(runner.inputs.at(-1) ?? '') - 1;
    expect(commandBytes).toBeGreaterThanOrEqual(MAX_COMMAND_LINE_BYTES - 1);
    expect(commandBytes).toBeLessThanOrEqual(MAX_COMMAND_LINE_BYTES);
    expect(await new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path }).read()).toBe(value.text);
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

    const write = new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path, run: runner.run }).write(JSON.stringify(tooLong));

    await expect(write).rejects.toThrow(`security reads at most ${MAX_COMMAND_LINE_BYTES}`);
    expect(runner.commands).toHaveLength(1);
    expect(await readAppItem(keychain)).toEqual({ padding: '' });
  } finally {
    await deleteTestKeychain(keychain);
  }
});

// A locked (or access-denied) keychain must not read as an empty one, or a restart would look like a first
// launch and open the browser to sign in again. The read is answered with `security`'s refusal for a locked
// keychain macOS cannot ask the owner to unlock (a locked screen, DarkWake, no GUI session): one of the ways,
// like a cancelled unlock prompt, that a locked keychain fails without returning a value. It is replayed because
// on an awake GUI session macOS shows its unlock prompt and the read waits for the owner, and the prompt stays on
// screen even when the read is abandoned. It is refused as a locked keychain, the cause the start names in the menu.
test('refuses to read a locked keychain instead of reporting that it holds no item', async () => {
  const item = new Keychain({ account: APP_KEYCHAIN_ACCOUNT, run: replay(LOCKED_KEYCHAIN_REFUSAL) });

  const read = item.read();

  await expect(read).rejects.toThrow(KeychainLockedError);
});

// A sign-in the bridge ended deletes the item, and a delete that finds none (already gone) is no failure.
test('deletes the item, and a delete with no item left to delete succeeds', async () => {
  const keychain = await createTestKeychain();
  try {
    const item = new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path });
    await item.write('{}');

    await item.delete();

    expect(await item.read()).toBeUndefined();
    await expect(item.delete()).resolves.toBeUndefined();
  } finally {
    await deleteTestKeychain(keychain);
  }
});

test.each(ITEM_CALLS)('a $call that security fails names its exit status and quotes nothing security printed', async ({ attempt }) => {
  const item = new Keychain({ account: APP_KEYCHAIN_ACCOUNT, run: replay(UNCLAIMED_FAILURE) });

  const failure = attempt(item);

  await expect(failure).rejects.not.toThrow(SECURITY_OUTPUT_MARKER);
  await expect(failure).rejects.toThrow('security exit 1');
});

/**
 * Stores a minimal value first (the one command the runner has seen), and from the length of that command
 * works out the largest JSON value whose write command still fits the line bound (the value goes in hex, two
 * bytes per byte, so the command lands on the bound or one byte short of it).
 */
async function largestFittingValue(keychain: TestKeychain): Promise<{ value: Value; runner: RecordingRunner }> {
  const runner = recordingRunner();
  const minimal = JSON.stringify({ padding: '' });
  await new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path, run: runner.run }).write(minimal);
  const fixedBytes = Buffer.byteLength(runner.inputs[0] ?? '') - 1 - minimal.length * 2;
  const padding = 'p'.repeat(Math.floor((MAX_COMMAND_LINE_BYTES - fixedBytes) / 2) - minimal.length);
  return { value: { text: JSON.stringify({ padding }), json: { padding } }, runner };
}

/** A runner that answers every `security` command with `result`, without starting a process. */
function replay(result: ProcessResult): RunProcess {
  return () => Promise.resolve(result);
}
