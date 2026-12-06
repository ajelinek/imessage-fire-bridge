// F003 TSM007: the bridge's Firestore rules (firestore.rules) let only the owner-claim session read, and only the outbox.
// A client without the owner claim reads nothing, the owner-claim session writes nothing (every write goes through the
// function's Admin SDK) and reads no client registration, and the outbox is left exactly as it was.
// The session reads only while its Mac app is still the live Mac app: revoking it, or another app signing in as the Mac
// app, denies the old session's next read.
import { randomUUID } from 'node:crypto';
import { addDoc, collection, deleteDoc, doc, getDoc, getDocs, updateDoc, type Firestore, type FirestoreError } from 'firebase/firestore';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { expect, test } from 'vitest';
import { PROJECT_ID } from '../src/web-config.js';
import {
  type BridgeClient,
  clearOutbox,
  clientRecordId,
  type Connection,
  connectWith,
  EMULATOR_OWNER_UID,
  type FirebaseSession,
  type FirestoreDocument,
  freshAccessToken,
  otherAccountSession,
  outboxDocuments,
  ownerClaimSession,
  ownerGoogleSession,
  ownerIdToken,
  PUBLIC_BASE_URL,
  revokeListedApp,
  signedOutClient,
  signInWithFirebaseToken,
  writeClientRecord,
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

/** How a Mac app stops being the live Mac app: what happens, and the new Mac app's connection when there is one. */
type MacAppEnding = { ending: string; end: (macApp: Connection) => Promise<Connection | undefined> };

const MAC_APP_ENDINGS: MacAppEnding[] = [
  {
    ending: 'the owner revokes that Mac app',
    end: async (macApp) => {
      await revokeListedApp(macApp, clientRecordId(macApp.clientId));
      return undefined;
    },
  },
  { ending: 'another app signs in as the Mac app', end: async () => connectWith(await ownerIdToken(), PUBLIC_BASE_URL) },
];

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
    who: 'a session with the owner claim alone, as Mac apps signed in before the record binding hold',
    attempt: 'read the open send request',
    caller: () => ownerCustomTokenSession({ owner: true }),
    tryIt: readOpenRequest,
  },
  {
    who: 'a session whose app claim names no client record',
    attempt: 'read the open send request',
    caller: () => ownerCustomTokenSession({ owner: true, app: randomUUID(), ver: 1 }),
    tryIt: readOpenRequest,
  },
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

test("the Mac app's owner-claim session reads the outbox, also once its record has no tokenVersion (never revoked: version 1) @TS019 @happyPath", async () => {
  // Given the Mac app signed in and holds its owner-claim session, and the outbox holds an open send request.
  const { macApp, session } = await macAppSession();
  try {
    const { requestId } = await outboxWithOpenRequest();

    // Then the session reads it.
    expect(await outcomeOf(readOpenRequest(session.db, requestId))).toBe('allowed');

    // When the Mac app's record loses its tokenVersion, as a record that was never revoked may lack it.
    await writeClientRecord(macApp.clientId, {}, ['tokenVersion']);

    // Then the session still reads it, and the Mac app's tokens (version 1) still refresh.
    expect(await outcomeOf(readOpenRequest(session.db, requestId))).toBe('allowed');
    await freshAccessToken(macApp);
  } finally {
    await session.close().finally(clearOutbox);
  }
});

test.each(MAC_APP_ENDINGS)("once $ending, the old Mac app's owner-claim session can no longer read the outbox @TS019 @errorPath", async ({ end }) => {
  // Given the Mac app signed in and holds its owner-claim session, which reads the outbox's open send request.
  const { macApp, session } = await macAppSession();
  try {
    const { requestId } = await outboxWithOpenRequest();
    expect(await outcomeOf(readOpenRequest(session.db, requestId))).toBe('allowed');

    // When the row's ending happens.
    const successor = await end(macApp);

    // Then the old session's next read is denied.
    expect(await outcomeOf(readOpenRequest(session.db, requestId))).toBe('permission-denied');

    // And a new Mac app's own session reads it.
    if (successor === undefined) return;
    const successorSession = await ownerClaimSession(successor.tokens.access_token);
    try {
      expect(await outcomeOf(readOpenRequest(successorSession.db, requestId))).toBe('allowed');
    } finally {
      await successorSession.close();
    }
  } finally {
    await session.close().finally(clearOutbox);
  }
});

/** The owner-claim session for the access token the Mac app holds: one the bridge issued for its public address. */
async function appOwnerClaimSession(): Promise<BridgeClient> {
  return (await macAppSession()).session;
}

/** A session for the owner's UID with these custom-token claims, minted by the Admin SDK on the Auth emulator. */
async function ownerCustomTokenSession(claims: object): Promise<FirebaseSession> {
  const admin = initializeAdminApp({ projectId: PROJECT_ID }, `rules-${randomUUID()}`);
  try {
    return await signInWithFirebaseToken(await getAdminAuth(admin).createCustomToken(EMULATOR_OWNER_UID, claims));
  } finally {
    await deleteAdminApp(admin);
  }
}

/** A Mac-app sign-in (for the bridge's public address), and the owner-claim session its access token gets. */
async function macAppSession(): Promise<{ macApp: Connection; session: FirebaseSession }> {
  const macApp = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL);
  return { macApp, session: await ownerClaimSession(macApp.tokens.access_token) };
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
