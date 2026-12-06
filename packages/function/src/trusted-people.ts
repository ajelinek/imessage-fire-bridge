// Trusted people (F018): the owner's list of people whose texts may ask an agent for a reply or action, the one document
// system/trustedUsers (D03: { data: { entries }, updatedAt }; a missing document is an empty list). Any client reads it;
// only the Mac app changes it (router.ts's macAppProcedure). Each entry is a full name and a phone number (E.164) and/or
// an email (lowercase), as api-contract.ts's normalizeRecipient normalizes a recipient (a phone number read in the owner's
// default phone region, F025, as outbox create reads one), with an id the bridge makes and the client time it was added (a
// server timestamp can't go inside an array); a field it lacks is left out, never null. An add, update or remove is one
// transaction on the document and system/settings: a phone number that is none in the owner's region is refused as
// invalid_phone, one or an email that matches another entry's (handleMatchKey) as a duplicate, and an add beyond
// MAX_TRUSTED_PEOPLE as full. The sender matcher is built from one read of the list per call, never cached, so a change
// takes effect on the next read; a send's trusted-message basis (outbox create's askedBy) is checked the same way, with
// the cited message, at send time. Nothing here logs.
import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { handleMatchKey, normalizeRecipient, type PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { settingsDocument } from './message-store.js';
import type { TrustedPersonInput, UpdateTrustedPersonInput } from './router.js';
import { ownerSettingsOf } from './settings.js';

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
/**
 * Why an add or update was refused: its phone number is none in the owner's default phone region, its phone number or
 * email is another entry's, or (an add) the list is full.
 */
export type TrustedPersonRefusal = 'invalid_phone' | 'duplicate' | 'full';
/** Whether a message's sender handle (null for the owner) is on the list. */
export type SenderCheck = (handle: string | null) => boolean;

/** An entry as stored (D03). */
type StoredEntry = { id: string; fullName: string; email?: string; phone?: string; addedAt: Timestamp };
// A change to the stored entries: the entries to store and its answer.
type Changed<A> = { entries: StoredEntry[]; answer: A };
// What stores nothing: a refusal, or undefined (an unknown id).
type Unchanged = TrustedPersonRefusal | undefined;

function trustedUsersDocument(): DocumentReference {
  return db.collection('system').doc('trustedUsers');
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
  return changeEntries((entries, region) => {
    if (entries.length >= MAX_TRUSTED_PEOPLE) return 'full';
    return replaced(entries, { id: randomUUID(), addedAt: Timestamp.now() }, input, region);
  });
}

/** Replaces the entry's name, phone number and email (one left out is removed), keeping its id and added time; undefined when no entry has the id. */
export function updateTrustedPerson({ id, ...input }: UpdateTrustedPersonInput): Promise<TrustedPersonAnswer | TrustedPersonRefusal | undefined> {
  return changeEntries((entries, region) => {
    const stored = entries.find((entry) => entry.id === id);
    return stored && replaced(entries, stored, input, region);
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
  const entryOf = senderLookup(await trustedUsersDocument().get());
  return (handle) => entryOf(handle) !== undefined;
}

/**
 * The full name of the trusted person who sent this stored message, read with the list now; undefined unless the message
 * exists, is no one-time code, is not the owner's own, and its sender handle is on the list.
 */
export async function trustedAuthorOf(messageGuid: string): Promise<string | undefined> {
  const [message, list] = await db.getAll(db.collection('messages').doc(messageGuid), trustedUsersDocument());
  if (!message?.exists || message.get('isOtp') !== false || message.get('isFromMe') !== false) return undefined;
  const handle: unknown = message.get('senderHandle');
  return typeof handle === 'string' ? senderLookup(list)(handle)?.fullName : undefined;
}

// Runs the change on the stored entries and the owner's default phone region (system/settings, read in the same
// transaction), storing its entries (and the update time) when it has any.
function changeEntries<A, U extends Unchanged>(change: (entries: StoredEntry[], region: PhoneRegion) => Changed<A> | U): Promise<A | U> {
  return db.runTransaction(async (transaction) => {
    const ref = trustedUsersDocument();
    const [stored, settings] = await transaction.getAll(ref, settingsDocument());
    const changed = change(entriesOf(stored), ownerSettingsOf(settings).defaultPhoneRegion);
    if (changed === undefined || typeof changed === 'string') return changed as U;
    transaction.set(ref, { data: { entries: changed.entries }, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return changed.answer;
  });
}

// The entries with the input stored under this id and added time, in place of the stored entry with the id (or added),
// unless its phone number is none in the region or another entry has its phone number or email.
function replaced(entries: StoredEntry[], { id, addedAt }: Pick<StoredEntry, 'id' | 'addedAt'>, input: TrustedPersonInput, region: PhoneRegion): Changed<TrustedPersonAnswer> | 'invalid_phone' | 'duplicate' {
  const fields = fieldsOf(input, region);
  if (fields === undefined) return 'invalid_phone';
  const entry: StoredEntry = { id, ...fields, addedAt };
  const others = entries.filter((other) => other.id !== id);
  const keys = matchKeys(entry);
  if (others.some((other) => matchKeys(other).some((key) => keys.includes(key)))) return 'duplicate';
  const at = entries.findIndex((stored) => stored.id === id);
  return { entries: at < 0 ? [...entries, entry] : entries.with(at, entry), answer: { person: personOf(entry) } };
}

// The input's fields as stored: the name trimmed, and the phone number (read in the region) and email normalized, each
// only when given; undefined when its phone number is none in the region.
function fieldsOf({ fullName, phone, email }: TrustedPersonInput, region: PhoneRegion): Pick<StoredEntry, 'fullName' | 'phone' | 'email'> | undefined {
  const storedPhone = phone === undefined ? undefined : handleOfKind(phone, false, region);
  if (phone !== undefined && storedPhone === undefined) return undefined;
  const storedEmail = email && trustedEmail(email);
  return { fullName: fullName.trim(), ...(storedPhone && { phone: storedPhone }), ...(storedEmail && { email: storedEmail }) };
}

// The value as a recipient handle of this kind (an email, or else a phone number read in the region, the US when none is
// given); undefined when it is not one.
function handleOfKind(value: string, email: boolean, region?: PhoneRegion): string | undefined {
  const recipient = normalizeRecipient(value, region);
  return recipient.kind === 'handle' && recipient.handle.includes('@') === email ? recipient.handle : undefined;
}

// The stored list's entry a sender handle (in any stored form) matches by handleMatchKey; none for the owner (no handle).
function senderLookup(list: DocumentSnapshot | undefined): (handle: string | null) => StoredEntry | undefined {
  const byKey = new Map(entriesOf(list).flatMap((entry) => matchKeys(entry).map((key) => [key, entry] as const)));
  return (handle) => {
    const key = handle === null ? undefined : handleMatchKey(handle);
    return key === undefined ? undefined : byKey.get(key);
  };
}

function matchKeys({ phone, email }: StoredEntry): string[] {
  return [phone, email].flatMap((handle) => (handle === undefined ? [] : (handleMatchKey(handle) ?? [])));
}

// The stored entries; none when the document or its entries are missing, and only those with an id and a name.
function entriesOf(snapshot: DocumentSnapshot | undefined): StoredEntry[] {
  const entries: unknown = snapshot?.get('data.entries');
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry: Partial<StoredEntry> | null) => typeof entry?.id === 'string' && typeof entry.fullName === 'string');
}

function personOf({ id, fullName, email, phone, addedAt }: StoredEntry): TrustedPerson {
  return { id, fullName, email: email ?? null, phone: phone ?? null, addedAt: isoOf(addedAt) };
}
