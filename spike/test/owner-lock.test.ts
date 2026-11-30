// Scenario 2: every tRPC procedure needs a signed-in user. Prod has one user (client sign-up disabled).
import { afterAll, describe, expect, it } from 'vitest';
import { deleteApp, type FirebaseApp } from 'firebase/app';
import { createApi, EMULATOR_OWNER_UID, ownerSession } from '../src/scripts/lib.js';

const apps: FirebaseApp[] = [];

afterAll(() => Promise.all(apps.map((app) => deleteApp(app))));

describe('tRPC owner lock', () => {
  it('rejects a request without a token as UNAUTHORIZED', async () => {
    const api = createApi('emulator', async () => '');
    await expect(api.auth.token.query()).rejects.toMatchObject({ data: { code: 'UNAUTHORIZED' } });
  });

  it('rejects a garbage bearer token as UNAUTHORIZED', async () => {
    const api = createApi('emulator', async () => 'not-a-token');
    await expect(api.outbox.create.mutate({ to: 'x@example.com', text: 'nope' })).rejects.toMatchObject({ data: { code: 'UNAUTHORIZED' } });
  });

  it('returns the owner a custom token that signs in with the owner claim', async () => {
    const owner = await ownerSession('emulator');
    apps.push(owner.app);
    const user = owner.auth.currentUser;
    expect(user?.uid).toBe(EMULATOR_OWNER_UID);
    expect((await user?.getIdTokenResult())?.claims['owner']).toBe(true);
  });
});
