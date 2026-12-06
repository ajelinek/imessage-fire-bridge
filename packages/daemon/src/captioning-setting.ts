// The owner's attachment captioning choice (F008), kept on this Mac in its own file in the app's data folder
// (captioning.json, written readable by the owner only), as the rebuild schedule is (rebuild-schedule.ts): which
// captioner runs, Off (the default, also for a missing, unreadable or invalid file), the Claude, Codex or OpenCode preset, or the
// owner's own command (Custom), with that command. A choice is checked here, wherever it comes from (main checks the
// Captioning window's every save through it): Custom needs a command that is not blank, at most
// MAX_CUSTOM_COMMAND_LENGTH long and free of NUL characters. The command stays on this Mac: it is never sent to the
// bridge, and nothing here logs. D03's settings.captioningEnabled has no settings document yet (F025), so the on/off
// choice is kept here too.
import { join } from 'node:path';
import { readJsonFile, writeJsonFile } from './json-file.js';

/** Which captioner runs: none (the default), a preset's CLI, or the owner's own command. */
export type Captioner = (typeof CAPTIONERS)[number];
/** The owner's captioning choice: the captioner, and the owner's command (kept once saved, run only for Custom). */
export type CaptioningChoice = { captioner: Captioner; customCommand?: string };
/** Why a choice is refused: no known captioner, or (for Custom) a blank, too long or invalid command. */
export type ChoiceRefusal = 'unknownCaptioner' | 'noCommand' | 'commandTooLong' | 'invalidCommand';
/** What choosing answers: saved, or refused and nothing saved. */
export type ChoiceResult = { saved: true } | { saved: false; refusal: ChoiceRefusal };

export const CAPTIONING_FILE = 'captioning.json';
/** The longest custom command the owner can save, in UTF-16 code units. */
export const MAX_CUSTOM_COMMAND_LENGTH = 4_000;
const CAPTIONERS = ['off', 'claude', 'codex', 'opencode', 'custom'] as const;
/** The choice with nothing saved: Off. */
export const CAPTIONING_OFF: CaptioningChoice = { captioner: 'off' };
// Only the owner can read or write the file: it may hold the owner's command.
const FILE_MODE = 0o600;

export class CaptioningSetting {
  private saved: CaptioningChoice;

  constructor(private readonly options: { userDataDir: string }) {
    const read = checkedChoice(readJsonFile(this.path()));
    this.saved = typeof read === 'string' ? CAPTIONING_OFF : read;
  }

  /** The choice the owner saved; Off until one is. */
  get choice(): CaptioningChoice {
    return this.saved;
  }

  /**
   * The owner chose this (as the Captioning window sends it): checked, then saved at once, to the file first so a write
   * that fails (and throws) leaves the saved choice as it was; a refused one saves nothing.
   */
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

/**
 * This input as a choice, or why it is refused: a known captioner, with its command when that is usable (Custom needs
 * one; another captioner keeps a usable one and drops any other).
 */
function checkedChoice(input: unknown): CaptioningChoice | ChoiceRefusal {
  const { captioner, customCommand } = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const known = CAPTIONERS.find((name) => name === captioner);
  if (known === undefined) return 'unknownCaptioner';
  const command = commandRefusal(customCommand);
  if (command === undefined) return { captioner: known, customCommand: customCommand as string };
  return known === 'custom' ? command : { captioner: known };
}

// Why this is no usable command, or undefined when it is one.
function commandRefusal(command: unknown): ChoiceRefusal | undefined {
  if (typeof command !== 'string' || command.trim() === '') return 'noCommand';
  if (command.length > MAX_CUSTOM_COMMAND_LENGTH) return 'commandTooLong';
  return command.includes('\u0000') ? 'invalidCommand' : undefined;
}
