// Scenario 1: outbox is owner-claim read-only; everything else is closed to clients.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp } from 'firebase/app';
import { GoogleAuthProvider, signInWithCredential } from 'firebase/auth';
import { collection, doc, getDocs, setDoc } from 'firebase/firestore';
import { initClient, ownerSession } from '../src/scripts/lib.js';

let owner: Awaited<ReturnType<typeof ownerSession>>;
const intruder = initClient('emulator', 'rules-intruder');
const anonymous = initClient('emulator', 'rules-anonymous');

beforeAll(async () => {
  owner = await ownerSession('emulator');
  // A second user only exists on the emulator; prod has client sign-up disabled.
  const fakeGoogle = JSON.stringify({ sub: 'rules-intruder', email: 'intruder@spike.test', email_verified: true });
  await signInWithCredential(intruder.auth, GoogleAuthProvider.credential(fakeGoogle));
  await owner.api.outbox.create.mutate({ to: 'rules@example.com', text: 'rules test' });
});

afterAll(() => Promise.all([owner.app, intruder.app, anonymous.app].map((app) => deleteApp(app))));

describe('firestore.rules on db bridge', () => {
  it('lets the owner-claim client read the outbox', async () => {
    const snapshot = await getDocs(collection(owner.db, 'outbox'));
    expect(snapshot.size).toBeGreaterThan(0);
  });

  it('denies an owner-claim client write to the outbox', async () => {
    await expect(setDoc(doc(owner.db, 'outbox', 'client-write'), { to: 'x', text: 'y' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
  });

  it('denies an authenticated non-owner read of the outbox', async () => {
    await expect(getDocs(collection(intruder.db, 'outbox'))).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('denies an unauthenticated read of the outbox', async () => {
    await expect(getDocs(collection(anonymous.db, 'outbox'))).rejects.toMatchObject({ code: 'permission-denied' });
  });

  it('denies an owner-claim read of the messages collection', async () => {
    await expect(getDocs(collection(owner.db, 'messages'))).rejects.toMatchObject({ code: 'permission-denied' });
  });
});
