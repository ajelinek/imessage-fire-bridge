// The Mac app's test keychain: a dedicated keychain file (never the login keychain) made and deleted per test, readers
// of the app's Keychain item on it, and process runners (recording, and replaying a cancelled unlock prompt) the app's
// `security` calls go through.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { bridgeTarget } from '../src/bridge.js';
import { Keychain, KEYCHAIN_SERVICE, runProcess, type ProcessResult, type RunProcess } from '../src/keychain.js';

/** A keychain file in its own temp directory, made for one test and deleted after it. */
export type TestKeychain = { dir: string; path: string };
/** A process runner that runs the real command and records what it was given. */
export type RecordingRunner = {
  run: RunProcess;
  /** The argv (command first) of every process started, in order. */
  commands: string[][];
  /** The stdin each of those processes was given, in the same order. */
  inputs: string[];
};
/**
 * A runner on which the owner cancels macOS's prompt to unlock the keychain: until unlock() (and again from lock()),
 * every read of a Keychain item gets `security`'s answer for a cancelled unlock prompt, without starting a process, so
 * the item itself is never touched; every other command runs for real.
 */
export type CancelledUnlockReplay = {
  run: RunProcess;
  /** How many times the app has asked the Keychain (read its item) through this runner, before and after unlock(). */
  reads(): number;
  /** The owner unlocks the keychain at macOS's prompt: the replay ends, so each read from now on runs for real. */
  unlock(): void;
  /** The login keychain locks again and the owner cancels macOS's prompt: the replay resumes for each read from now on. */
  lock(): void;
};
/** The bridge token pair the app's Keychain item holds. */
export type TokenPair = { access_token: string; refresh_token: string };

const SECURITY = '/usr/bin/security';
/** The account of the app's Keychain item for the emulator bridge. */
export const APP_KEYCHAIN_ACCOUNT = bridgeTarget('emulator').baseUrl.host;
// The `security` options that name the app's Keychain item for the emulator bridge.
const APP_ITEM = ['-s', KEYCHAIN_SERVICE, '-a', APP_KEYCHAIN_ACCOUNT];
// Unlocks only the throwaway test keychain; it is not an app secret.
const TEST_KEYCHAIN_PASSWORD = 'daemon-test';
const run = promisify(execFile);
// What `security` reports when the owner cancels macOS's unlock prompt: errSecUserCanceled (-128) exits with its low
// byte, 128 (as errSecItemNotFound, -25300, exits 44), and prints the error's message. The message is that OSStatus's
// text; the call-name prefix before it is illustrative, not captured from a real run.
const CANCELLED_UNLOCK_PROMPT: ProcessResult = {
  status: 128,
  stdout: '',
  stderr: 'security: SecKeychainSearchCopyNext: User canceled the operation.',
};
// The `security` commands that read and delete a Keychain item (the app's command line starts with them).
const READ_COMMAND = 'find-generic-password';
export const DELETE_COMMAND = 'delete-generic-password';

async function createTestKeychain(): Promise<TestKeychain> {
  const dir = await mkdtemp(join(tmpdir(), 'daemon-keychain-'));
  const path = join(dir, 'test.keychain-db');
  await run(SECURITY, ['create-keychain', '-p', TEST_KEYCHAIN_PASSWORD, path]);
  return { dir, path };
}

async function deleteTestKeychain({ dir, path }: TestKeychain): Promise<void> {
  await run(SECURITY, ['delete-keychain', path]);
  await rm(dir, { recursive: true, force: true });
}

/** The app's Keychain item for the emulator bridge, parsed, or undefined when the item does not exist. */
export async function readAppItem(keychain: TestKeychain): Promise<Record<string, unknown> | undefined> {
  try {
    const { stdout } = await run(SECURITY, [READ_COMMAND, ...APP_ITEM, '-w', keychain.path]);
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The bridge token pair in the app's Keychain item; throws when the item holds none. */
export async function storedTokens(keychain: TestKeychain): Promise<TokenPair> {
  const item = await readAppItem(keychain);
  const tokens = item?.['tokens'] as Partial<TokenPair> | undefined;
  if (!tokens?.access_token || !tokens.refresh_token) throw new Error('the Keychain item holds no bridge tokens');
  return { access_token: tokens.access_token, refresh_token: tokens.refresh_token };
}

/** The client id of the registration the app keeps in its Keychain item. */
export async function registeredClientId(keychain: TestKeychain): Promise<string> {
  const registration = (await readAppItem(keychain))?.['clientInformation'] as { client_id?: string } | undefined;
  if (!registration?.client_id) throw new Error('the Keychain item holds no registration');
  return registration.client_id;
}

/** Deletes the app's Keychain item for the emulator bridge from this test keychain only; rejects when there is none. */
export async function deleteAppItem(keychain: TestKeychain): Promise<void> {
  await run(SECURITY, [DELETE_COMMAND, ...APP_ITEM, keychain.path]);
}

/** The app's Keychain item on this test keychain, read and written as the app does (its raw value), through the real `security` or this runner. */
export function appItem(keychain: TestKeychain, run?: RunProcess): Keychain {
  return new Keychain({ account: APP_KEYCHAIN_ACCOUNT, path: keychain.path, run });
}

/** Records each process `underlying` is asked to start (the real runner when omitted), then starts it there. */
export function recordingRunner(underlying: RunProcess = runProcess): RecordingRunner {
  const commands: string[][] = [];
  const inputs: string[] = [];
  function run(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
    commands.push([command, ...args]);
    inputs.push(input);
    return underlying(command, args, input);
  }
  return { run, commands, inputs };
}

/** From now on, on this runner, the owner cancels every macOS prompt to unlock the keychain until unlock(), and again from lock() (CancelledUnlockReplay). */
export function cancelledUnlockReplay(): CancelledUnlockReplay {
  let reads = 0;
  let unlocked = false;
  function run(command: string, args: readonly string[], input: string): ReturnType<RunProcess> {
    const isRead = input.startsWith(READ_COMMAND);
    if (isRead) reads += 1;
    if (isRead && !unlocked) return Promise.resolve(CANCELLED_UNLOCK_PROMPT);
    return runProcess(command, args, input);
  }
  return {
    run,
    reads: () => reads,
    unlock: () => {
      unlocked = true;
    },
    lock: () => {
      unlocked = false;
    },
  };
}

/** Runs the test body on a fresh test keychain and deletes the keychain however the body ends. */
export async function withTestKeychain(body: (keychain: TestKeychain) => Promise<void>): Promise<void> {
  const keychain = await createTestKeychain();
  try {
    await body(keychain);
  } finally {
    await deleteTestKeychain(keychain);
  }
}
