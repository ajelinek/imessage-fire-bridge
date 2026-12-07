// The app's one Keychain item, through /usr/bin/security. Security: `security -i` reads commands from stdin and the
// value goes in hex (-X), so no secret is ever on a process argv; the item's ACL trusts /usr/bin/security (accepted risk).
// Interactive mode reads 4096-byte lines and runs a longer command split, so one over 4095 bytes is refused up front.
import { spawn } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'imessage-fire-bridge';

export type ProcessResult = { status: number | null; stdout: string; stderr: string };
export type RunProcess = (command: string, args: readonly string[], input: string) => Promise<ProcessResult>;
type ReadRefusal = 'itemNotFound' | 'locked';
/** Production omits `path` (the login keychain) and `run`; tests pass a dedicated keychain and/or an injected runner. */
export type KeychainOptions = { account: string; path?: string; run?: RunProcess };

const SECURITY = '/usr/bin/security';
const PROMPT = 'security> ';
// What `security` prints on stderr once it has deleted an item (measured on macOS 27 on a test keychain).
const DELETED_MESSAGE = 'password has been deleted.';
/** Measured on macOS 27; test/keychain.test.ts holds the bound. */
export const MAX_COMMAND_LINE_BYTES = 4095;
// Interactive mode splits its command line on whitespace, so arguments may not contain any (or quotes).
const UNSAFE_ARGUMENT = /[\s"'\\]/;
// Matched by exit status (the OSStatus's low byte), else by stderr. Only errSecItemNotFound means nothing is stored;
// any other failure must not pass for a first launch. The locked exits (-128, -25308, -25293) are derived from the
// OSStatus, not yet captured from a real run.
const READ_REFUSALS: readonly { cause: ReadRefusal; statuses: readonly number[]; message: RegExp }[] = [
  { cause: 'itemNotFound', statuses: [44], message: /could not be found in the keychain/ },
  {
    cause: 'locked',
    statuses: [128, 36, 51],
    message: /User canceled the operation|User interaction is not allowed|passphrase you entered is not correct/,
  },
];

/** The keychain is locked and stays so; the message holds no `security` output. */
export class KeychainLockedError extends Error {
  constructor(exitStatus: number | null) {
    super(`the keychain is locked (${securityExit(exitStatus)})`);
    this.name = 'KeychainLockedError';
  }
}

export class Keychain {
  private readonly account: string;
  private readonly path: string | undefined;
  private readonly run: RunProcess;

  constructor({ account, path, run = runProcess }: KeychainOptions) {
    this.account = account;
    this.path = path;
    this.run = run;
  }

  /** Undefined when there is no item; throws KeychainLockedError when locked. No error quotes `security`'s output. */
  async read(): Promise<string | undefined> {
    const { status, stdout, stderr } = await this.security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', this.account, '-w']);
    if (status === 0 && stderr === '') return stdout;
    const refusal = readRefusal(status, stderr);
    if (refusal === 'itemNotFound') return undefined;
    if (refusal === 'locked') throw new KeychainLockedError(status);
    throw new Error(`Keychain read failed (${securityExit(status)})`);
  }

  /** A failure's error quotes nothing of `security`'s output. */
  async write(value: string): Promise<void> {
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const { status, stderr } = await this.security(['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', this.account, '-X', hex]);
    if (status !== 0 || stderr !== '') throw new Error(`Keychain write failed (${securityExit(status)})`);
  }

  /** No item to delete is not an error. A failure's error quotes nothing of `security`'s output. */
  async delete(): Promise<void> {
    const { status, stderr } = await this.security(['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', this.account]);
    if (status === 0 && stderr === DELETED_MESSAGE) return;
    if (readRefusal(status, stderr) === 'itemNotFound') return;
    throw new Error(`Keychain delete failed (${securityExit(status)})`);
  }

  private async security(args: string[]): Promise<ProcessResult> {
    const commandLine = [...args, ...(this.path === undefined ? [] : [this.path])];
    if (commandLine.some((arg) => UNSAFE_ARGUMENT.test(arg))) throw new Error('Keychain arguments cannot contain whitespace or quotes');
    const command = commandLine.join(' ');
    const bytes = Buffer.byteLength(command, 'utf8');
    if (bytes > MAX_COMMAND_LINE_BYTES) throw new Error(`Keychain command is ${bytes} bytes; security reads at most ${MAX_COMMAND_LINE_BYTES}`);
    const result = await this.run(SECURITY, ['-i'], `${command}\n`);
    return { status: result.status, stdout: withoutPrompts(result.stdout), stderr: withoutPrompts(result.stderr) };
  }
}

export function runProcess(command: string, args: readonly string[], input: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

function withoutPrompts(output: string): string {
  return output.replaceAll(PROMPT, '').trim();
}

// Security: errors name only the exit status, since what `security` printed can hold the item's value.
function securityExit(status: number | null): string {
  return `security exit ${status ?? '-'}`;
}

// The exit status decides first; the message only when no refusal claims the status.
function readRefusal(status: number | null, stderr: string): ReadRefusal | undefined {
  const byStatus = READ_REFUSALS.find(({ statuses }) => status !== null && statuses.includes(status));
  return (byStatus ?? READ_REFUSALS.find(({ message }) => message.test(stderr)))?.cause;
}
