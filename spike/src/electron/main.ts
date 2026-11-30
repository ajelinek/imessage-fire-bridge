// Echo app main process. Does the daemon-side work (owner sign-in, outbox listener) and mirrors the
// outbox and connection state to the renderer over IPC. Usage: pnpm echo [--env emulator|prod]
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { app, BrowserWindow } from 'electron';
import { onIdTokenChanged } from 'firebase/auth';
import {
  collection,
  DocumentReference,
  onSnapshot,
  Timestamp,
  type Firestore,
  type QuerySnapshot,
} from 'firebase/firestore';
import { ownerSession, toEnv, type Env } from '../scripts/lib.js';

type OutboxRow = { id: string; [field: string]: unknown };
type Status = {
  env: Env;
  uid: string | null;
  tokenRefreshedAt: string | null;
  listener: 'connecting' | 'live' | 'failed';
  lastError: string | null;
  docs: number;
};
type Channel = 'outbox' | 'status';

const env = toEnv(parseArgs({ options: { env: { type: 'string' } } }).values.env);
const latest = new Map<Channel, unknown>();
let status: Status = { env, uid: null, tokenRefreshedAt: null, listener: 'connecting', lastError: null, docs: 0 };
let window: BrowserWindow | undefined;

app.on('window-all-closed', () => app.quit());
void app.whenReady().then(start);

async function start(): Promise<void> {
  window = createWindow();
  try {
    const owner = await ownerSession(env);
    onIdTokenChanged(owner.auth, (user) => {
      updateStatus({ uid: user?.uid ?? null, tokenRefreshedAt: new Date().toISOString() });
    });
    listen(owner.db, 1);
  } catch (error) {
    updateStatus({ listener: 'failed', lastError: `sign-in failed: ${String(error)}` });
  }
}

function createWindow(): BrowserWindow {
  const created = new BrowserWindow({
    width: 1100,
    height: 700,
    title: `Outbox echo (${env})`,
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false },
  });
  created.webContents.on('console-message', (event) => console.log(`renderer: ${event.message}`));
  created.webContents.on('did-finish-load', () => {
    console.log('window loaded');
    for (const [channel, payload] of latest) created.webContents.send(channel, payload);
  });
  void created.loadFile(join(import.meta.dirname, 'index.html'));
  return created;
}

// The emulator listener has been seen to die mid-stream (see d1 findings), so resubscribe a limited
// number of times and keep the last error visible in the status line.
function listen(db: Firestore, resubscribesLeft: number): void {
  onSnapshot(collection(db, 'outbox'), publishOutbox, (error) => {
    const giveUp = resubscribesLeft === 0;
    const lastError = `${new Date().toISOString()} ${error.code}: ${error.message} (${giveUp ? 'gave up' : 'resubscribed'})`;
    console.error(`listener error: ${lastError}`);
    updateStatus({ listener: giveUp ? 'failed' : 'connecting', lastError });
    if (!giveUp) listen(db, resubscribesLeft - 1);
  });
}

function publishOutbox(snapshot: QuerySnapshot): void {
  const rows: OutboxRow[] = snapshot.docs.map((doc) => ({ id: doc.id, ...toPlain(doc.data()) }));
  // Sorted here instead of orderBy('createdAt') so hand-made docs without createdAt still show (first).
  rows.sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
  console.log(`outbox snapshot: ${rows.length} docs, ${snapshot.docChanges().length} changes`);
  send('outbox', rows);
  updateStatus({ listener: 'live', docs: rows.length });
}

function updateStatus(patch: Partial<Status>): void {
  status = { ...status, ...patch };
  send('status', status);
}

function send(channel: Channel, payload: unknown): void {
  latest.set(channel, payload);
  if (window && !window.isDestroyed() && !window.webContents.isLoading()) window.webContents.send(channel, payload);
}

function sortKey(row: OutboxRow): string {
  return typeof row['createdAt'] === 'string' ? row['createdAt'] : '~';
}

// IPC only carries structured-clone data: Timestamps become ISO strings, references become paths.
function toPlain(data: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(data, plainValue)) as Record<string, unknown>;
}

function plainValue(this: Record<string, unknown>, key: string, value: unknown): unknown {
  const original = this[key];
  if (original instanceof Timestamp) return original.toDate().toISOString();
  if (original instanceof DocumentReference) return original.path;
  return value;
}
