// Owner outbox listener. Usage: tsx src/scripts/listen.ts [--env emulator|prod] [--probe]
import { parseArgs } from 'node:util';
import { onIdTokenChanged } from 'firebase/auth';
import { collection, doc, getDocs, onSnapshot, setDoc, type Timestamp } from 'firebase/firestore';
import { ownerSession, toEnv } from './lib.js';

const { values } = parseArgs({ options: { env: { type: 'string' }, probe: { type: 'boolean', default: false } } });
const env = toEnv(values.env);
const owner = await ownerSession(env);
console.log(`${stamp()} signed in as ${owner.auth.currentUser?.uid} (${env})`);

if (values.probe) {
  await probe(owner);
  process.exit(0);
}

onIdTokenChanged(owner.auth, async (user) => {
  const result = await user?.getIdTokenResult();
  console.log(`${stamp()} id token changed: issued ${result?.issuedAtTime}, expires ${result?.expirationTime}`);
});

onSnapshot(
  collection(owner.db, 'outbox'),
  (snapshot) => {
    for (const change of snapshot.docChanges()) {
      const data = change.doc.data();
      const changedAt = (data['updatedAt'] ?? data['createdAt']) as Timestamp | undefined;
      const latency = changedAt ? `${Date.now() - changedAt.toMillis()}ms` : 'n/a';
      console.log(`${stamp()} ${change.type} ${change.doc.id} status=${data['status']} latency=${latency}`);
    }
  },
  (error) => console.error(`${stamp()} listener error: ${error.code} ${error.message}`),
);

async function probe(owner: Awaited<ReturnType<typeof ownerSession>>): Promise<void> {
  report('owner read of outbox allowed', await succeeds(getDocs(collection(owner.db, 'outbox'))));
  report('owner direct write denied', !(await succeeds(setDoc(doc(owner.db, 'outbox', 'probe-write'), { probe: true }))));
  // No prod non-owner probe: with sign-up disabled, a second user can't exist. test/rules.test.ts
  // covers the rule on the emulator.
}

async function succeeds(operation: Promise<unknown>): Promise<boolean> {
  try {
    await operation;
    return true;
  } catch (error) {
    console.log(`  -> ${(error as { code?: string }).code ?? String(error)}`);
    return false;
  }
}

function report(check: string, passed: boolean): void {
  console.log(`${passed ? 'PASS' : 'FAIL'} ${check}`);
}

function stamp(): string {
  return new Date().toISOString();
}
