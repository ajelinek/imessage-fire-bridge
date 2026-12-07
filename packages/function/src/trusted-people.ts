// Trusted people: whose texts may ask an agent for a reply or action, in the one document system/trustedUsers.
// Any client reads it; only the Mac app changes it. The list is read fresh per call, never cached, so a change applies
// on the next read. Nothing here logs.
import { randomUUID } from 'node:crypto';
import { FieldValue, Timestamp, type DocumentReference, type DocumentSnapshot } from 'firebase-admin/firestore';
import { handleMatchKey, normalizeRecipient, type PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { isoOf } from './message-reads.js';
import { settingsDocument } from './message-store.js';
import type { TrustedPersonInput, UpdateTrustedPersonInput } from './router.js';
import { ownerSettingsOf } from './settings.js';

/** Keeps the one document far below Firestore's 1 MiB. */
export const MAX_TRUSTED_PEOPLE = 200;
export type TrustedPerson = { id: string; fullName: string; email: string | null; phone: string | null; addedAt: string | null };
/** Sorted by full name. */
export type TrustedPeople = { people: TrustedPerson[] };
export type TrustedPersonAnswer = { person: TrustedPerson };
export type TrustedPersonRemoved = { removed: true; id: string };
/** invalid_phone: not a number in the owner's default region; duplicate: another entry's phone or email; full: at the cap. */
export type TrustedPersonRefusal = 'invalid_phone' | 'duplicate' | 'full';
/** handle is null for the owner, who is never on the list. */
export type SenderCheck = (handle: string | null) => boolean;

/**
 * Phone is E.164, email lowercase; a missing field is left out, never null. addedAt is client time, since a server
 * timestamp can't go inside an array.
 */
type StoredEntry = { id: string; fullName: string; email?: string; phone?: string; addedAt: Timestamp };
type Changed<A> = { entries: StoredEntry[]; answer: A };
// A refusal, or undefined for an unknown id: nothing is stored.
type Unchanged = TrustedPersonRefusal | undefined;

function trustedUsersDocument(): DocumentReference {
  return db.collection('system').doc('trustedUsers');
}

/** The email lowercased as stored; undefined when it is not an email. */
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

/** Replaces name, phone and email (one left out is removed), keeping id and addedAt; undefined for an unknown id. */
export function updateTrustedPerson({ id, ...input }: UpdateTrustedPersonInput): Promise<TrustedPersonAnswer | TrustedPersonRefusal | undefined> {
  return changeEntries((entries, region) => {
    const stored = entries.find((entry) => entry.id === id);
    return stored && replaced(entries, stored, input, region);
  });
}

/** undefined for an unknown id. */
export function removeTrustedPerson(id: string): Promise<TrustedPersonRemoved | undefined> {
  return changeEntries((entries) => {
    const kept = entries.filter((entry) => entry.id !== id);
    return kept.length === entries.length ? undefined : { entries: kept, answer: { removed: true, id } };
  });
}

/** A matcher for sender handles in any stored form, built from one read of the list now. */
export async function trustedSenders(): Promise<SenderCheck> {
  const entryOf = senderLookup(await trustedUsersDocument().get());
  return (handle) => entryOf(handle) !== undefined;
}

/**
 * The trusted sender's full name, checked against the list at send time; undefined unless the message exists, is not
 * a one-time code, is not the owner's own, and its sender is on the list.
 */
export async function trustedAuthorOf(messageGuid: string): Promise<string | undefined> {
  const [message, list] = await db.getAll(db.collection('messages').doc(messageGuid), trustedUsersDocument());
  if (!message?.exists || message.get('isOtp') !== false || message.get('isFromMe') !== false) return undefined;
  const handle: unknown = message.get('senderHandle');
  return typeof handle === 'string' ? senderLookup(list)(handle)?.fullName : undefined;
}

// One transaction over the list and system/settings (for the owner's default phone region).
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

// Upserts the entry by id, unless its phone is invalid in the region or another entry has its phone or email.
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

// undefined when a given phone is not a number in the region.
function fieldsOf({ fullName, phone, email }: TrustedPersonInput, region: PhoneRegion): Pick<StoredEntry, 'fullName' | 'phone' | 'email'> | undefined {
  const storedPhone = phone === undefined ? undefined : handleOfKind(phone, false, region);
  if (phone !== undefined && storedPhone === undefined) return undefined;
  const storedEmail = email && trustedEmail(email);
  return { fullName: fullName.trim(), ...(storedPhone && { phone: storedPhone }), ...(storedEmail && { email: storedEmail }) };
}

// The value as an email or phone handle (phone read in the region, the US when none is given); undefined if not that kind.
function handleOfKind(value: string, email: boolean, region?: PhoneRegion): string | undefined {
  const recipient = normalizeRecipient(value, region);
  return recipient.kind === 'handle' && recipient.handle.includes('@') === email ? recipient.handle : undefined;
}

// Matches by handleMatchKey, so any stored form of a handle finds its entry.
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

// A missing document is an empty list; entries without an id and name are skipped.
function entriesOf(snapshot: DocumentSnapshot | undefined): StoredEntry[] {
  const entries: unknown = snapshot?.get('data.entries');
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry: Partial<StoredEntry> | null) => typeof entry?.id === 'string' && typeof entry.fullName === 'string');
}

function personOf({ id, fullName, email, phone, addedAt }: StoredEntry): TrustedPerson {
  return { id, fullName, email: email ?? null, phone: phone ?? null, addedAt: isoOf(addedAt) };
}
