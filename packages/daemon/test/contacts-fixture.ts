// The F005 Contacts fixture: an AddressBook source database (Sources/<id>/AddressBook-v22.abcddb) in a temp folder the
// app is pointed at in place of ~/Library/Application Support/AddressBook, written card by card with node:sqlite. Only
// the tables and columns the app reads are created. It never opens the real Contacts.
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type ContactCard = { first?: string; last?: string; organization?: string; phones?: string[]; emails?: string[] };

const ADDRESS_BOOK_SCHEMA = `
  CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT);
  CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
  CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);
`;
// Where the source database waits while the Contacts can't be read.
const SET_ASIDE = '.set-aside';

/** The fixture Contacts: one AddressBook source database under Sources/, written card by card. */
export class FixtureContacts {
  private readonly db: DatabaseSync;
  private readonly path: string;

  constructor(dir: string) {
    const source = join(dir, 'Sources', randomUUID().toUpperCase());
    mkdirSync(source, { recursive: true });
    this.path = join(source, 'AddressBook-v22.abcddb');
    this.db = new DatabaseSync(this.path);
    this.db.exec(ADDRESS_BOOK_SCHEMA);
  }

  /** Adds this card; returns its record ID, for renaming or deleting it later. */
  addCard({ first, last, organization, phones = [], emails = [] }: ContactCard): number {
    const owner = Number(this.db.prepare('INSERT INTO ZABCDRECORD (ZFIRSTNAME, ZLASTNAME, ZORGANIZATION) VALUES (?, ?, ?)').run(first ?? null, last ?? null, organization ?? null).lastInsertRowid);
    for (const phone of phones) this.db.prepare('INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?, ?)').run(owner, phone);
    for (const email of emails) this.db.prepare('INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?, ?)').run(owner, email);
    return owner;
  }

  renameCard(card: number, { first, last, organization }: ContactCard): void {
    this.db.prepare('UPDATE ZABCDRECORD SET ZFIRSTNAME = ?, ZLASTNAME = ?, ZORGANIZATION = ? WHERE Z_PK = ?').run(first ?? null, last ?? null, organization ?? null, card);
  }

  /** Deletes this card with its phone numbers and emails. */
  deleteCard(card: number): void {
    for (const table of ['ZABCDPHONENUMBER', 'ZABCDEMAILADDRESS']) this.db.prepare(`DELETE FROM ${table} WHERE ZOWNER = ?`).run(card);
    this.db.prepare('DELETE FROM ZABCDRECORD WHERE Z_PK = ?').run(card);
  }

  /**
   * The Contacts can't be read: the source database is set aside and a file that is not a SQLite database takes its
   * place.
   */
  makeUnreadable(): void {
    renameSync(this.path, `${this.path}${SET_ASIDE}`);
    writeFileSync(this.path, 'not a SQLite database');
  }

  /** The Contacts can be read again: the source database is put back. */
  makeReadableAgain(): void {
    renameSync(`${this.path}${SET_ASIDE}`, this.path);
  }

  close(): void {
    this.db.close();
  }
}
