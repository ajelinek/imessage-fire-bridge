// The Auth emulator's accounts and the Firebase client sessions on the emulators: owner sign-in, other Firebase clients
// of the bridge's database (signed out, the owner's Google sign-in, another account's), and account admin.
import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  signInWithCredential,
  signInWithCustomToken,
  type Auth,
  type User,
  type UserCredential,
} from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { EMULATOR_OWNER_UID } from '../scripts/emulator-env.mjs';
import { BRIDGE_DATABASE_ID, PROJECT_ID, WEB_CONFIG } from '../src/web-config.js';
import { EMULATOR_OWNER_HEADERS, FIRESTORE_EMULATOR } from './firestore-records.js';

type GoogleAccount = { sub: string; email: string };
/** A client Firebase app on the emulators, with Firestore on the bridge's database; close() ends it. */
export type BridgeClient = { db: Firestore; close(): Promise<void> };
/** A client Firebase session signed in on the Auth emulator, with Firestore on the bridge's database; close() ends it. */
export type FirebaseSession = BridgeClient & { user: User };

// The bridge's pinned owner on the emulator (emulator-env.mjs forces OWNER_UID to it).
export { EMULATOR_OWNER_UID };

const AUTH_EMULATOR_URL = 'http://127.0.0.1:9099';
const AUTH_EMULATOR_ADMIN = `${AUTH_EMULATOR_URL}/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}`;
const EMULATOR_OWNER_GOOGLE: GoogleAccount = { sub: 'emulator-owner-google', email: 'owner@bridge.test' };

/** A Firebase ID token for the owner's Google account on the Auth emulator. */
export async function ownerIdToken(): Promise<string> {
  await ensureEmulatorOwner();
  return (await signInWithGoogle(EMULATOR_OWNER_GOOGLE)).idToken;
}

// Signs a Google account in on the Auth emulator (creating its user if new).
async function signInWithGoogle(account: GoogleAccount): Promise<{ user: User; idToken: string }> {
  const { user, close } = await googleSession(account);
  try {
    return { user, idToken: await user.getIdToken() };
  } finally {
    await close();
  }
}

/** The owner's own Google sign-in, which carries no owner claim (only /firebase-token's sign-in does). */
export async function ownerGoogleSession(): Promise<FirebaseSession> {
  await ensureEmulatorOwner();
  return googleSession(EMULATOR_OWNER_GOOGLE);
}

/**
 * A Google sign-in for another account than the owner's, without the owner claim: an account the test creates through
 * the Auth emulator's admin API, so it controls the UID and can delete it (the deployed bridge also disables sign-up).
 * close() ends the session and deletes the account.
 */
export async function otherAccountSession(): Promise<FirebaseSession> {
  const uid = `other-account-${randomUUID()}`;
  const account = { sub: `${uid}-google`, email: `${uid}@bridge.test` };
  await createGoogleUser(uid, account);
  const session = await googleSession(account).catch(async (error: unknown) => {
    await deleteEmulatorUser(uid);
    throw error;
  });
  return { ...session, close: () => session.close().finally(() => deleteEmulatorUser(uid)) };
}

/** A client of the bridge's database that is not signed in, as anyone could start one with the public web config. */
export function signedOutClient(): BridgeClient {
  const { app, db } = emulatorApp();
  return { db, close: () => deleteApp(app) };
}

export async function deleteEmulatorUser(uid: string): Promise<void> {
  const response = await emulatorAdmin('accounts:delete', { localId: uid });
  if (!response.ok) throw new Error(`auth emulator delete failed: ${response.status}`);
}

export function disableEmulatorUser(uid: string): Promise<void> {
  return setEmulatorUserDisabled(uid, true);
}

/** Puts the fixed owner account back, existing and enabled, after a test disabled or deleted it. */
export async function restoreEmulatorOwner(): Promise<void> {
  await ensureEmulatorOwner();
  await setEmulatorUserDisabled(EMULATOR_OWNER_UID, false);
}

/** The UID of every account in the Auth emulator, in UID order. */
export async function emulatorAccountUids(): Promise<string[]> {
  const response = await emulatorAdmin('accounts:query', { returnUserInfo: true });
  if (!response.ok) throw new Error(`auth emulator query failed: ${response.status}`);
  const { userInfo = [] } = (await response.json()) as { userInfo?: { localId: string }[] };
  return userInfo.map(({ localId }) => localId);
}

// The Auth emulator gives IdP users random UIDs, so pre-create the owner with a fixed UID and a
// linked google.com identity; the fake Google credential then signs in as that user.
function ensureEmulatorOwner(): Promise<void> {
  return createGoogleUser(EMULATOR_OWNER_UID, EMULATOR_OWNER_GOOGLE);
}

// Creates a user with this UID and a linked google.com identity through the Auth emulator's admin API, so the test
// controls its UID and can delete it (the deployed bridge also disables sign-up).
async function createGoogleUser(uid: string, { sub, email }: GoogleAccount): Promise<void> {
  const users = [{ localId: uid, email, emailVerified: true, providerUserInfo: [{ providerId: 'google.com', rawId: sub, email }] }];
  const response = await emulatorAdmin('accounts:batchCreate', { users });
  if (!response.ok) throw new Error(`auth emulator batchCreate failed: ${response.status}`);
}

// Signs a Google account in on the Auth emulator with the fake Google credential, keeping the session open.
function googleSession(account: GoogleAccount): Promise<FirebaseSession> {
  const credential = GoogleAuthProvider.credential(JSON.stringify({ ...account, email_verified: true }));
  return emulatorSession((auth) => signInWithCredential(auth, credential));
}

// Signs in with a custom token from /firebase-token, as the Mac app does, keeping the session open.
export function signInWithFirebaseToken(customToken: string): Promise<FirebaseSession> {
  return emulatorSession((auth) => signInWithCustomToken(auth, customToken));
}

// A client Firebase session signed in by this step on a fresh app; the app is deleted if the sign-in fails.
async function emulatorSession(signIn: (auth: Auth) => Promise<UserCredential>): Promise<FirebaseSession> {
  const { app, auth, db } = emulatorApp();
  try {
    const { user } = await signIn(auth);
    return { user, db, close: () => deleteApp(app) };
  } catch (error) {
    await deleteApp(app);
    throw error;
  }
}

// A client Firebase app on the Auth emulator, with Firestore on the bridge's database, uniquely named so sign-ins never
// share state; the caller owns its lifetime and deletes it. Given a mock user token (EMULATOR_OWNER_TOKEN for an
// administrator), Firestore sends it as that user.
export function emulatorApp(mockUserToken?: string): { app: FirebaseApp; auth: Auth; db: Firestore } {
  const app = initializeApp(WEB_CONFIG, `test-${randomUUID()}`);
  const auth = getAuth(app);
  connectAuthEmulator(auth, AUTH_EMULATOR_URL, { disableWarnings: true });
  const db = getFirestore(app, BRIDGE_DATABASE_ID);
  connectFirestoreEmulator(db, FIRESTORE_EMULATOR.host, FIRESTORE_EMULATOR.port, mockUserToken === undefined ? {} : { mockUserToken });
  return { app, auth, db };
}

async function setEmulatorUserDisabled(uid: string, disabled: boolean): Promise<void> {
  const response = await emulatorAdmin('accounts:update', { localId: uid, disableUser: disabled });
  if (!response.ok) throw new Error(`auth emulator ${disabled ? 'disable' : 'enable'} failed: ${response.status}`);
}

function emulatorAdmin(method: string, body: unknown): Promise<Response> {
  return fetch(`${AUTH_EMULATOR_ADMIN}/${method}`, {
    method: 'POST',
    headers: { ...EMULATOR_OWNER_HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
