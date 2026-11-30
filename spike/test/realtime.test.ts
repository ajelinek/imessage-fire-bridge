// Scenarios 3 and 4: the owner listener sees tRPC writes in realtime and after reconnecting.
// Runs the same path as listen.ts: tRPC over HTTP to the functions emulator, owner custom-token sign-in.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deleteApp } from 'firebase/app';
import { collection, disableNetwork, enableNetwork, onSnapshot } from 'firebase/firestore';
import { ownerSession } from '../src/scripts/lib.js';

type SeenEvent = { id: string; status: string; at: number };

const seen: SeenEvent[] = [];
let owner: Awaited<ReturnType<typeof ownerSession>>;
let unsubscribe = () => {};

beforeAll(async () => {
  owner = await ownerSession('emulator');
  // Wait for the initial server snapshot so the tests measure change delivery, not listen start-up.
  await new Promise<void>((resolve, reject) => {
    unsubscribe = onSnapshot(
      collection(owner.db, 'outbox'),
      (snapshot) => {
        for (const change of snapshot.docChanges()) {
          seen.push({ id: change.doc.id, status: String(change.doc.get('status')), at: Date.now() });
        }
        resolve();
      },
      reject,
    );
  });
});

afterAll(async () => {
  unsubscribe();
  await deleteApp(owner.app);
});

describe('owner outbox listener', () => {
  it('sees a created item within 2000ms and status changes in order', async () => {
    const startedAt = Date.now();
    const { id } = await owner.api.outbox.create.mutate({ to: 'owner@example.com', text: 'realtime' });
    const created = await waitForStatus(id, 'queued');
    expect(created.at - startedAt).toBeLessThan(2000);

    for (const status of ['claimed', 'sending', 'sent'] as const) {
      await owner.api.outbox.setStatus.mutate({ id, status });
      await waitForStatus(id, status);
    }
    expect(statusesFor(id)).toEqual(['queued', 'claimed', 'sending', 'sent']);
  });

  it('delivers an item created while the client was offline once it reconnects', async () => {
    await disableNetwork(owner.db);
    const { id } = await owner.api.outbox.create.mutate({ to: 'owner@example.com', text: 'offline' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(statusesFor(id)).toEqual([]);

    await enableNetwork(owner.db);
    await waitForStatus(id, 'queued', 10_000);
  });
});

function statusesFor(id: string): string[] {
  return seen.filter((event) => event.id === id).map((event) => event.status);
}

async function waitForStatus(id: string, status: string, timeoutMs = 2000): Promise<SeenEvent> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const event = seen.find((candidate) => candidate.id === id && candidate.status === status);
    if (event) return event;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`outbox ${id} never reached ${status} within ${timeoutMs}ms`);
}
