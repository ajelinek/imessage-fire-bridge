// Trusted people (F018): the owner's list of people agents may auto-respond to and act for, the one document
// system/trustedUsers (D03: { data: { entries }, updatedAt }; a missing document is an empty list). Any client reads it;
// only the Mac app changes it (router.ts's macAppProcedure). Each entry is a full name and a phone number (E.164) and/or
// an email (lowercase), as api-contract.ts's normalizeRecipient normalizes a recipient, with an id the bridge makes and
// the client time it was added (a server timestamp can't go inside an array); a field it lacks is left out, never null.
// An add, update or remove is one transaction on the document: a phone number or email that matches another entry's
// (handleMatchKey) is refused as a duplicate, and an add beyond MAX_TRUSTED_PEOPLE as full. The sender matcher is built
// from one read of the list per call, never cached, so a change takes effect on the next read. Nothing here logs.
import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { handleMatchKey, normalizeRecipient } from './api-contract.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import type { TrustedPersonInput, UpdateTrustedPersonInput } from './router.js';

/** The most people the list holds: keeps the one document far below Firestore's 1 MiB. */
export const MAX_TRUSTED_PEOPLE = 200;
/** A trusted person as the list gives it; addedAt an ISO string. */
export type TrustedPerson = { id: string; fullName: string; email: string | null; phone: string | null; addedAt: string | null };
/** The list, sorted by full name. */
export type TrustedPeople = { people: TrustedPerson[] };
/** What an add or update answers: the person as stored. */
export type TrustedPersonAnswer = { person: TrustedPerson };
/** What a remove answers. */
export type TrustedPersonRemoved = { removed: true; id: string };
/** Why an add or update was refused: its phone number or email is another entry's, or (an add) the list is full. */
export type TrustedPersonRefusal = 'duplicate' | 'full';
/** Whether a message's sender handle (null for the owner) is on the list. */
export type SenderCheck = (handle: string | null) => boolean;

/** An entry as stored (D03). */
type StoredEntry = { id: string; fullName: string; email?: string; phone?: string; addedAt: Timestamp };
// A change to the stored entries: the entries to store and its answer.
type Changed<A> = { entries: StoredEntry[]; answer: A };
// What stores nothing: a refusal, or undefined (an unknown id).
type Unchanged = TrustedPersonRefusal | undefined;

export function trustedUsersDocument(): DocumentReference {
  return db.collection('system').doc('trustedUsers');
}

/** This phone number as an entry stores it (E.164); undefined when it is not one. */
export function trustedPhone(phone: string): string | undefined {
  return handleOfKind(phone, false);
}

/** This email as an entry stores it (lowercase); undefined when it is not one. */
export function trustedEmail(email: string): string | undefined {
  return handleOfKind(email, true);
}

export async function listTrustedPeople(): Promise<TrustedPeople> {
  const people = entriesOf(await trustedUsersDocument().get()).map(personOf);
  return { people: people.sort((a, b) => a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)) };
}

export function addTrustedPerson(input: TrustedPersonInput): Promise<TrustedPersonAnswer | TrustedPersonRefusal | undefined> {
  return changeEntries((entries) => {
    if (entries.length >= MAX_TRUSTED_PEOPLE) return 'full';
    return replaced(entries, { id: randomUUID(), ...fieldsOf(input), addedAt: Timestamp.now() });
  });
}

/** Replaces the entry's name, phone number and email (one left out is removed), keeping its id and added time; undefined when no entry has the id. */
export function updateTrustedPerson({ id, ...input }: UpdateTrustedPersonInput): Promise<TrustedPersonAnswer | TrustedPersonRefusal | undefined> {
  return changeEntries((entries) => {
    const stored = entries.find((entry) => entry.id === id);
    return stored && replaced(entries, { id, ...fieldsOf(input), addedAt: stored.addedAt });
  });
}

/** Removes the entry; undefined when no entry has the id. */
export function removeTrustedPerson(id: string): Promise<TrustedPersonRemoved | undefined> {
  return changeEntries((entries) => {
    const kept = entries.filter((entry) => entry.id !== id);
    return kept.length === entries.length ? undefined : { entries: kept, answer: { removed: true, id } };
  });
}

/**
 * Whether a message's sender handle (chat.db's, in any stored form) is on the list, from one read of it now; the owner
 * (no handle) never is.
 */
export async function trustedSenders(): Promise<SenderCheck> {
  const keys = new Set(entriesOf(await trustedUsersDocument().get()).flatMap(matchKeys));
  return (handle) => {
    const key = handle === null ? undefined : handleMatchKey(handle);
    return key !== undefined && keys.has(key);
  };
}

// Runs the change on the stored entries in one transaction, storing its entries (and the update time) when it has any.
function changeEntries<A, U extends Unchanged>(change: (entries: StoredEntry[]) => Changed<A> | U): Promise<A | U> {
  return db.runTransaction(async (transaction) => {
    const ref = trustedUsersDocument();
    const changed = change(entriesOf(await transaction.get(ref)));
    if (changed === undefined || typeof changed === 'string') return changed as U;
    transaction.set(ref, { data: { entries: changed.entries }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return changed.answer;
  });
}

// The entries with this one in place of the stored entry with its id (or added), unless another entry has its phone
// number or email.
function replaced(entries: StoredEntry[], entry: StoredEntry): Changed<TrustedPersonAnswer> | 'duplicate' {
  const others = entries.filter(({ id }) => id !== entry.id);
  const keys = matchKeys(entry);
  if (others.some((other) => matchKeys(other).some((key) => keys.includes(key)))) return 'duplicate';
  const at = entries.findIndex(({ id }) => id === entry.id);
  return { entries: at < 0 ? [...entries, entry] : entries.with(at, entry), answer: { person: personOf(entry) } };
}

// The input's fields as stored: the name trimmed, and the phone number and email normalized, each only when given.
function fieldsOf({ fullName, phone, email }: TrustedPersonInput): Pick<StoredEntry, 'fullName' | 'phone' | 'email'> {
  const [storedPhone, storedEmail] = [phone && trustedPhone(phone), email && trustedEmail(email)];
  return { fullName: fullName.trim(), ...(storedPhone && { phone: storedPhone }), ...(storedEmail && { email: storedEmail }) };
}

// The value as a recipient handle of this kind (an email, or else a phone number); undefined when it is not one.
function handleOfKind(value: string, email: boolean): string | undefined {
  const recipient = normalizeRecipient(value);
  return recipient.kind === 'handle' && recipient.handle.includes('@') === email ? recipient.handle : undefined;
}

function matchKeys({ phone, email }: StoredEntry): string[] {
  return [phone, email].flatMap((handle) => (handle === undefined ? [] : (handleMatchKey(handle) ?? [])));
}

// The stored entries; none when the document or its entries are missing, and only those with an id and a name.
function entriesOf(snapshot: DocumentSnapshot): StoredEntry[] {
  const entries: unknown = snapshot.get('data.entries');
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry: Partial<StoredEntry> | null) => typeof entry?.id === 'string' && typeof entry.fullName === 'string');
}

function personOf({ id, fullName, email, phone, addedAt }: StoredEntry): TrustedPerson {
  return { id, fullName, email: email ?? null, phone: phone ?? null, addedAt: isoOf(addedAt) };
}
