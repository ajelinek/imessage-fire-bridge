// Contacts names for chat.db handles, read-only from the AddressBook source databases
// (<contactsDir>/Sources/*/AddressBook-v22.abcddb) with the built-in node:sqlite, the way the iphone plugin's
// contacts.py reads them. Phone numbers match on their last 10 digits, emails case-insensitively; a name is the card's
// first and last name, else its organization. The first card (by source, then record) wins, so duplicates resolve the
// same way every time. Contacts that can't be read give no names, and say so (readable false), so sync goes on without
// them and the bridge keeps the names it already has. Names, and read errors (they could quote card data), are never
// logged.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Looks up the Contacts name for a handle (a phone number or email), or null when no card has it. `readable` is false
 * when the Contacts exist but can't be read, so every name is null without saying the handle has no card.
 */
export type ContactNames = { readable: boolean; nameFor(handle: string): string | null };
type CardRow = { first: string | null; last: string | null; organization: string | null; value: string | null };

const SOURCE_DB = 'AddressBook-v22.abcddb';
// The signature of a Sources folder that exists but can't be listed (never a list of absolute paths).
const UNLISTABLE = 'unlistable';
const PHONE_DIGITS = 10;
const CARD_COLUMNS = 'r.ZFIRSTNAME AS first, r.ZLASTNAME AS last, r.ZORGANIZATION AS organization';
const PHONES = `SELECT ${CARD_COLUMNS}, p.ZFULLNUMBER AS value FROM ZABCDRECORD r JOIN ZABCDPHONENUMBER p ON p.ZOWNER = r.Z_PK ORDER BY r.Z_PK, p.Z_PK`;
const EMAILS = `SELECT ${CARD_COLUMNS}, e.ZADDRESS AS value FROM ZABCDRECORD r JOIN ZABCDEMAILADDRESS e ON e.ZOWNER = r.Z_PK ORDER BY r.Z_PK, e.Z_PK`;

/** The Contacts names, reloaded only when an AddressBook source database (or its WAL) changes. */
export class ContactsBook {
  private signature: string | undefined;
  private names: ContactNames = namesFrom(new Map(), true);

  constructor(private readonly contactsDir: string) {}

  current(): ContactNames {
    const sources = sourceDatabases(this.contactsDir);
    const signature = sources?.map((path) => `${path}:${modifiedAt(path)}:${modifiedAt(`${path}-wal`)}`).join('|') ?? UNLISTABLE;
    if (signature !== this.signature) {
      this.signature = signature;
      this.names = sources === undefined ? namesFrom(new Map(), false) : loadNames(sources);
    }
    return this.names;
  }
}

function namesFrom(byKey: ReadonlyMap<string, string>, readable: boolean): ContactNames {
  return { readable, nameFor: (handle) => byKey.get(handleKey(handle) ?? '') ?? null };
}

// The key a handle or a card's number or email matches on: an email lowercased, a phone number's last 10 digits.
function handleKey(value: string): string | undefined {
  if (value.includes('@')) return value.toLowerCase();
  const digits = value.replace(/\D/g, '');
  return digits.length >= PHONE_DIGITS ? digits.slice(-PHONE_DIGITS) : undefined;
}

function loadNames(sources: string[]): ContactNames {
  const byKey = new Map<string, string>();
  let readable = true;
  for (const path of sources) {
    try {
      for (const row of sourceCards(path)) addCard(byKey, row);
    } catch {
      // An unreadable source gives no names (its error could quote card data, so it is not logged).
      readable = false;
    }
  }
  return namesFrom(byKey, readable);
}

function sourceCards(path: string): CardRow[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return [...db.prepare(PHONES).all(), ...db.prepare(EMAILS).all()] as CardRow[];
  } finally {
    db.close();
  }
}

function addCard(byKey: Map<string, string>, { first, last, organization, value }: CardRow): void {
  const name = [first, last].filter(Boolean).join(' ').trim() || organization?.trim();
  const key = value === null ? undefined : handleKey(value);
  if (name && key !== undefined && !byKey.has(key)) byKey.set(key, name);
}

// The source databases; none when there is no Sources folder (no Contacts at all), undefined when it can't be listed.
function sourceDatabases(contactsDir: string): string[] | undefined {
  const sourcesDir = join(contactsDir, 'Sources');
  try {
    return readdirSync(sourcesDir)
      .sort()
      .map((source) => join(sourcesDir, source, SOURCE_DB))
      .filter((path) => modifiedAt(path) !== undefined);
  } catch (error) {
    // No permission to list it (Full Disk Access not granted yet): the Contacts can't be read.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

// When this file last changed, or undefined when it is missing or can't be read.
function modifiedAt(path: string): number | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    return undefined;
  }
}
