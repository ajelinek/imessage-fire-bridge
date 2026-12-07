// The owner's attachment captioning choice, in an owner-only file on this Mac; Off when missing or invalid. Every choice
// is checked here, wherever it comes from. The custom command never leaves this Mac, and nothing here logs.
import { join } from 'node:path';
import { readJsonFile, writeJsonFile } from './json-file.js';

export type Captioner = (typeof CAPTIONERS)[number];
/** customCommand is kept once saved but runs only for Custom. */
export type CaptioningChoice = { captioner: Captioner; customCommand?: string };
export type ChoiceRefusal = 'unknownCaptioner' | 'noCommand' | 'commandTooLong' | 'invalidCommand';
export type ChoiceResult = { saved: true } | { saved: false; refusal: ChoiceRefusal };

export const CAPTIONING_FILE = 'captioning.json';
/** The longest custom command the owner can save, in UTF-16 code units. */
export const MAX_CUSTOM_COMMAND_LENGTH = 4_000;
const CAPTIONERS = ['off', 'claude', 'codex', 'opencode', 'custom'] as const;
export const CAPTIONING_OFF: CaptioningChoice = { captioner: 'off' };
// Only the owner can read or write the file: it may hold the owner's command.
const FILE_MODE = 0o600;

export class CaptioningSetting {
  private saved: CaptioningChoice;

  constructor(private readonly options: { userDataDir: string }) {
    const read = checkedChoice(readJsonFile(this.path()));
    this.saved = typeof read === 'string' ? CAPTIONING_OFF : read;
  }

  get choice(): CaptioningChoice {
    return this.saved;
  }

  /** Writes the file before updating memory, so a write that throws leaves the saved choice as it was. */
  choose(input: unknown): ChoiceResult {
    const checked = checkedChoice(input);
    if (typeof checked === 'string') return { saved: false, refusal: checked };
    writeJsonFile(this.path(), checked, FILE_MODE);
    this.saved = checked;
    return { saved: true };
  }

  private path(): string {
    return join(this.options.userDataDir, CAPTIONING_FILE);
  }
}

/** Custom needs a usable command; another captioner keeps a usable one and drops any other. */
function checkedChoice(input: unknown): CaptioningChoice | ChoiceRefusal {
  const { captioner, customCommand } = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const known = CAPTIONERS.find((name) => name === captioner);
  if (known === undefined) return 'unknownCaptioner';
  const command = commandRefusal(customCommand);
  if (command === undefined) return { captioner: known, customCommand: customCommand as string };
  return known === 'custom' ? command : { captioner: known };
}

function commandRefusal(command: unknown): ChoiceRefusal | undefined {
  if (typeof command !== 'string' || command.trim() === '') return 'noCommand';
  if (command.length > MAX_CUSTOM_COMMAND_LENGTH) return 'commandTooLong';
  return command.includes('\u0000') ? 'invalidCommand' : undefined;
}
