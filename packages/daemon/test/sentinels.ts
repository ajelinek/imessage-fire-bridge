// Random strings a test plants in what the app handles and then searches the logs and answers for: sentinels, the
// runs of N characters of a secret that a text may hold, the random phone numbers the F005 specs use as handles, and
// the random emoji sequences the F006 specs use as a tapback's emoji.
import { randomInt } from 'node:crypto';

/** The length of the random part of a sentinel. */
export const SENTINEL_LENGTH = 24;
const SENTINEL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** A new random string: this label, then SENTINEL_LENGTH random characters. */
export function sentinel(label = ''): string {
  return label + Array.from({ length: SENTINEL_LENGTH }, () => SENTINEL_ALPHABET.charAt(randomInt(SENTINEL_ALPHABET.length))).join('');
}

/** A text of this length repeating this sentinel (a new one when omitted). */
export function sentinelOfLength(length: number, unit = sentinel()): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

/** A new random "+1555" phone number. */
export function randomPhone(): string {
  return `+1555${String(randomInt(10_000_000)).padStart(7, '0')}`;
}

// A sentinel emoji sequence's length in emoji, each from Unicode's emoticons block (U+1F600 to U+1F64F): 80^6
// sequences, 12 UTF-16 code units, within the bridge's 32-unit emoji limit.
const SENTINEL_EMOJI_COUNT = 6;
const EMOTICONS_FIRST = 0x1f600;
const EMOTICONS_COUNT = 0x50;

/** A new random emoji sequence, as a tapback's emoji. */
export function sentinelEmoji(): string {
  return Array.from({ length: SENTINEL_EMOJI_COUNT }, () => String.fromCodePoint(EMOTICONS_FIRST + randomInt(EMOTICONS_COUNT))).join('');
}

/** The length of the runs of a sentinel searched for in a log or answer: shorter runs can match the ids in the bridge's
 * log by chance. */
export const SENTINEL_RUN = 8;

/** Every run of `length` consecutive characters of this value. */
function runsOf(value: string, length: number): string[] {
  return Array.from({ length: value.length - length + 1 }, (_, start) => value.slice(start, start + length));
}

/** The distinct runs of `length` characters of any of these values that this text holds (one scan of the text). */
export function runsFoundIn(text: string, values: string[], length: number): string[] {
  const runs = new Set(values.flatMap((value) => runsOf(value, length)));
  const found = new Set<string>();
  for (let start = 0; start + length <= text.length; start += 1) {
    const run = text.slice(start, start + length);
    if (runs.has(run)) found.add(run);
  }
  return [...found];
}
