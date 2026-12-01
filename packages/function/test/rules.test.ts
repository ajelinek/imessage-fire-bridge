// F003 TSM007: the bridge's Firestore rules (firestore.rules) let only the owner-claim session read, and only the outbox.
// A client without the owner claim reads nothing, the owner-claim session writes nothing (every write goes through the
// function's Admin SDK) and reads no client registration, and the outbox is left exactly as it was.
import { randomUUID } from 'node:crypto';
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, updateDoc, type Firestore, type FirestoreError } from 'firebase/firestore';
import { expect, test } from 'vitest';
import {
  type BridgeClient,
  clearOutbox,
  connectWith,
  type FirestoreDocument,
  otherAccountSession,
  outboxDocuments,
  ownerClaimSession,
  ownerGoogleSession,
  ownerIdToken,
  PUBLIC_BASE_URL,
  signedOutClient,
  writeFirestoreDocument,
} from './support.js';

/** One row: who tries (the Firebase client it starts), and the attempt it makes on the bridge's database. */
type Denial = {
  who: string;
  attempt: string;
  caller: () => Promise<BridgeClient>;
  tryIt: (db: Firestore, requestId: string) => Promise<unknown>;
};

const OUTBOX = 'outbox';
// An open (queued) send request with a recipient and text; the rules read none of its fields, so no other field is seeded.
const OPEN_REQUEST = { to: 'rules@recipient.test', text: 'rules test', status: 'queued' };

const readOpenRequest = (db: Firestore, requestId: string): Promise<unknown> => getDoc(doc(db, OUTBOX, requestId));

const DENIALS: Denial[] = [
  { who: 'a client that is not signed in', attempt: 'read the open send request', caller: async () => signedOutClient(), tryIt: readOpenRequest },
  {
    who: "the owner's own Google sign-in, which has no owner claim",
    attempt: 'read the open send request',
    caller: ownerGoogleSession,
    tryIt: readOpenRequest,
  },
  { who: "another account's sign-in, without the owner claim", attempt: 'read the open send request', caller: otherAccountSession, tryIt: readOpenRequest },
  {
    who: 'the owner-claim session',
    attempt: "change the open send request's status",
    caller: appOwnerClaimSession,
    tryIt: (db, requestId) => updateDoc(doc(db, OUTBOX, requestId), { status: 'sent' }),
  },
  {
    who: 'the owner-claim session',
    attempt: 'create a send request',
    caller: appOwnerClaimSession,
    tryIt: (db) => addDoc(collection(db, OUTBOX), OPEN_REQUEST),
  },
  {
    who: 'the owner-claim session',
    attempt: 'delete the open send request',
    caller: appOwnerClaimSession,
    tryIt: (db, requestId) => deleteDoc(doc(db, OUTBOX, requestId)),
  },
  {
    who: 'the owner-claim session',
    attempt: "read the bridge's client registrations",
    caller: appOwnerClaimSession,
    tryIt: (db) => getDocs(collection(db, 'oauthClients')),
  },
];

test.each(DENIALS)("the bridge's rules deny $who trying to $attempt, and the outbox is unchanged @TS019 @errorPath", async ({ caller, tryIt }) => {
  // Given the bridge is running on the emulator suite behind its public address, and the row's caller has its client.
  const client = await caller();
  try {
    // And the bridge's outbox holds an open send request.
    const { requestId, outbox } = await outboxWithOpenRequest();

    // When the caller tries the row's attempt.
    const outcome = await outcomeOf(tryIt(client.db, requestId));

    // Then the attempt is denied.
    expect(outcome).toBe('permission-denied');

    // And the outbox holds only that send request, exactly as it was.
    expect(await outboxDocuments()).toEqual(outbox);
  } finally {
    // The seeded send request (and any a broken rule let in) and any account the row created are removed.
    await client.close().finally(clearOutbox);
  }
});

/** The owner-claim session for the access token the Mac app holds: one the bridge issued for its public address. */
async function appOwnerClaimSession(): Promise<BridgeClient> {
  const { tokens } = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL);
  return ownerClaimSession(tokens.access_token);
}

/**
 * Empties the outbox and puts one open send request in it through the emulator's admin path, which bypasses the rules;
 * returns its id and the outbox as stored.
 */
async function outboxWithOpenRequest(): Promise<{ requestId: string; outbox: FirestoreDocument[] }> {
  await clearOutbox();
  const requestId = randomUUID();
  const fields = Object.fromEntries(Object.entries(OPEN_REQUEST).map(([field, value]) => [field, { stringValue: value }]));
  await writeFirestoreDocument(`${OUTBOX}/${requestId}`, fields);
  const outbox = await outboxDocuments();
  expect(outbox.map(({ name }) => name.split('/').at(-1))).toEqual([requestId]);
  return { requestId, outbox };
}

/** 'allowed' when the rules let the attempt through, else the error code it was refused with (no details). */
function outcomeOf(attempt: Promise<unknown>): Promise<string> {
  return attempt.then(
    () => 'allowed',
    (error: unknown) => (error as Partial<FirestoreError> | undefined)?.code ?? 'failed without an error code',
  );
}
