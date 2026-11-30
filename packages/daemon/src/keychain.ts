// The app's one Keychain item, through macOS's /usr/bin/security (adapted from the spike's oauth-daemon).
// `security -i` reads its command line from stdin and the value goes in hex (-X), so no secret is ever on a
// process argv. The item's ACL trusts /usr/bin/security, which created it (accepted risk, F003 overview).
// Interactive mode reads stdin in 4096-byte lines: a command of up to 4095 bytes arrives whole, a longer one
// is split and its first part runs alone, without the keychain path that ends it (measured on macOS 27 by a
// read-only probe on a test keychain; test/keychain.test.ts holds the bound). So a longer command is refused
// before `security` starts; the stored value is hex, so it gets about half of what the line has left.
import { spawn } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'imessage-fire-bridge';

export type ProcessResult = { status: number | null; stdout: string; stderr: string };
/** Starts `command` with `args`, writes `input` to its stdin, and resolves when it exits. */
export type RunProcess = (command: string, args: readonly string[], input: string) => Promise<ProcessResult>;
/** Production omits `path` (the login keychain) and `run`; tests pass a dedicated keychain and/or an injected runner. */
export type KeychainOptions = { account: string; path?: string; run?: RunProcess };

const SECURITY = '/usr/bin/security';
const PROMPT = 'security> ';
/** The longest command line, in bytes, that `security -i` reads as one command. */
export const MAX_COMMAND_LINE_BYTES = 4095;
// Interactive mode splits its command line on whitespace, so arguments may not contain any (or quotes).
const UNSAFE_ARGUMENT = /[\s"'\\]/;
// Only a missing item (errSecItemNotFound: exit 44, or its message where interactive mode reports it on
// stderr) means there is nothing stored; any other failure must not pass for a first launch.
const ITEM_NOT_FOUND_STATUS = 44;
const ITEM_NOT_FOUND_MESSAGE = /could not be found in the keychain/;

export class Keychain {
  private readonly account: string;
  private readonly path: string | undefined;
  private readonly run: RunProcess;

  constructor({ account, path, run = runProcess }: KeychainOptions) {
    this.account = account;
    this.path = path;
    this.run = run;
  }

  /** The item's value, or undefined when there is none; throws when the keychain cannot be read (locked, denied). */
  async read(): Promise<string | undefined> {
    const { status, stdout, stderr } = await this.security(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', this.account, '-w']);
    if (status === 0 && stderr === '') return stdout;
    if (status === ITEM_NOT_FOUND_STATUS || ITEM_NOT_FOUND_MESSAGE.test(stderr)) return undefined;
    throw new Error(`Keychain read failed: ${stderr || `exit ${status}`}`);
  }

  /** Creates or replaces the item's value. */
  async write(value: string): Promise<void> {
    const hex = Buffer.from(value, 'utf8').toString('hex');
    const { status, stderr } = await this.security(['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', this.account, '-X', hex]);
    if (status !== 0 || stderr !== '') throw new Error(`Keychain write failed: ${stderr || `exit ${status}`}`);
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
