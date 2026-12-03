// Random strings a test plants in what the app handles and then searches the logs and answers for: sentinels, the
// runs of N characters of a secret that a text may hold, the random phone numbers the F005 specs use as handles,
// the random emoji sequences the F006 specs use as a tapback's emoji, the random two-byte IDs F007's use as Messages
// IDs, and the sentinels one sync call is made of (Sentinels), each kept for the search.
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

// The accented Latin letters U+00C0 to U+00FF but the two signs among them (U+00D7 and U+00F7): each one UTF-16 code
// unit and two UTF-8 bytes.
const TWO_BYTE_ALPHABET = String.fromCharCode(...Array.from({ length: 0x40 }, (_, offset) => 0xc0 + offset)).replace(/[×÷]/gu, '');

/**
 * A new random "two-byte ID" of this many characters (F007 TS010's sentinel Messages ID), each an accented Latin
 * letter: `length` UTF-16 code units, twice as many UTF-8 bytes.
 */
export function twoByteId(length: number): string {
  return Array.from({ length }, () => TWO_BYTE_ALPHABET.charAt(randomInt(TWO_BYTE_ALPHABET.length))).join('');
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

/** A new random emoji sequence of this many emoji (each 2 UTF-16 code units), as a tapback's emoji. */
export function sentinelEmoji(count = SENTINEL_EMOJI_COUNT): string {
  return Array.from({ length: count }, () => String.fromCodePoint(EMOTICONS_FIRST + randomInt(EMOTICONS_COUNT))).join('');
}

/**
 * The length of the runs of a sentinel searched for in a log or answer: shorter runs can match the ids in the bridge's
 * log by chance.
 */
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

// An emoji of one UTF-16 code unit (U+263A), which ends a sentinel emoji sequence of an odd length.
const ONE_UNIT_EMOJI = '\u263a';

/** The sentinels one sync call is made of, each kept as the text whose runs are searched for. */
export class Sentinels {
  readonly #searched: string[] = [];

  /** A new sentinel. */
  next(): string {
    return this.#kept(sentinel());
  }

  /**
   * A text of this length repeating a new sentinel: its runs are those of one cycle of the sentinel, wrapping round.
   */
  text(length: number): string {
    const unit = sentinel();
    this.#searched.push(unit + unit.slice(0, SENTINEL_RUN - 1));
    return sentinelOfLength(length, unit);
  }

  /** A new sentinel emoji sequence exactly this many UTF-16 code units long, as a tapback's emoji. */
  emoji(length: number): string {
    return this.#kept(sentinelEmoji(Math.floor(length / 2)) + (length % 2 === 1 ? ONE_UNIT_EMOJI : ''));
  }

  /** The runs of SENTINEL_RUN characters from any sentinel that this text holds. */
  runsIn(text: string): string[] {
    return runsFoundIn(text, this.#searched, SENTINEL_RUN);
  }

  /** This value, kept for the search. */
  #kept(value: string): string {
    this.#searched.push(value);
    return value;
  }
}
