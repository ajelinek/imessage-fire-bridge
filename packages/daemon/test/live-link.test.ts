// F003 TSM002: once linked, the app keeps the bridge's open send requests current in realtime (ported from the
// spike's realtime test). The test writes the outbox as the bridge would, through the Firestore emulator, and
// watches the app's own outbox change feed.
import { expect, test, vi } from 'vitest';
import {
  createSendRequest,
  createTestKeychain,
  deleteTestKeychain,
  launchApp,
  linkOwner,
  menuShown,
  recordOutboxChanges,
  setSendRequestStatus,
  waitForChange,
} from './support.js';

const REALTIME_BUDGET_MS = 2_000;

test('open send requests reach the linked app within 2 seconds and their status changes arrive in order @TS003 @happyPath', async () => {
  // Given: the bridge on the emulator suite and the app linked as the owner.
  const keychain = await createTestKeychain();
  const launched = launchApp(keychain);
  const { app, logs } = launched;

  try {
    await linkOwner(launched);
    const changes = recordOutboxChanges(app);

    // When an open send request is created in the bridge's outbox.
    const createdAt = Date.now();
    const request = await createSendRequest();

    // Then the app holds that send request within 2 seconds.
    const added = await waitForChange(changes, { id: request.id, type: 'added', status: 'queued' });
    expect(added.at - createdAt).toBeLessThan(REALTIME_BUDGET_MS);
    expect(app.openSendRequests.has(request.id)).toBe(true);

    // When its status changes from "queued" to "claimed" and then to "sending".
    for (const status of ['claimed', 'sending']) {
      await setSendRequestStatus(request.id, status);
      await waitForChange(changes, { id: request.id, status });
    }

    // Then the app sees each status change in the order it happened.
    expect(changes.filter((change) => change.id === request.id).map(({ type, status }) => [type, status])).toEqual([
      ['added', 'queued'],
      ['modified', 'claimed'],
      ['modified', 'sending'],
    ]);

    // When the send request leaves the open statuses.
    await setSendRequestStatus(request.id, 'sent');
    await waitForChange(changes, { id: request.id, type: 'removed' });

    // Then the app no longer holds it among its open send requests.
    expect(app.openSendRequests.has(request.id)).toBe(false);

    // And no log the app wrote contains the send request's text or recipient.
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((line) => line.includes(request.text) || line.includes(request.to))).toEqual([]);
  } finally {
    await app.stop();
    await deleteTestKeychain(keychain);
  }
});

test('the link keeps delivering send requests after the app\'s Firebase sign-in refreshes @TS004 @happyPath', async () => {
  // Given: the bridge on the emulator suite and the app linked as the owner.
  const keychain = await createTestKeychain();
  const launched = launchApp(keychain);
  const { app } = launched;

  try {
    await linkOwner(launched);
    const user = app.firebaseUser;
    if (!user) throw new Error('the linked app has no Firebase user');
    const before = await user.getIdTokenResult();
    // ID-token times are whole seconds: let the clock pass the current token's second so a refresh is visible.
    const issuedAtMs = Date.parse(before.issuedAtTime);
    await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(issuedAtMs + 1_000), { timeout: 2_000, interval: 50 });

    // When the app's Firebase sign-in is refreshed.
    const refreshed = await user.getIdTokenResult(true);

    // Then the app is still signed in to Firebase carrying the owner claim.
    expect(Date.parse(refreshed.issuedAtTime)).toBeGreaterThan(issuedAtMs);
    expect(refreshed.token).not.toBe(before.token);
    expect(app.firebaseUser?.uid).toBe(user.uid);
    expect(refreshed.claims['owner']).toBe(true);

    // And the menu still shows "Linked".
    expect(menuShown(app).lines[0]).toBe('Linked');

    // When an open send request is created in the bridge's outbox.
    const changes = recordOutboxChanges(app);
    const createdAt = Date.now();
    const request = await createSendRequest();

    // Then the app holds that send request within 2 seconds.
    const added = await waitForChange(changes, { id: request.id, type: 'added', status: 'queued' });
    expect(added.at - createdAt).toBeLessThan(REALTIME_BUDGET_MS);
    expect(app.openSendRequests.has(request.id)).toBe(true);
  } finally {
    await app.stop();
    await deleteTestKeychain(keychain);
  }
});
