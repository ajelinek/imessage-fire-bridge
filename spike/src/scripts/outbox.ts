// Owner outbox writes through tRPC.
// Usage: tsx src/scripts/outbox.ts [--env emulator|prod] create <to> <text>
//        tsx src/scripts/outbox.ts [--env emulator|prod] status <id> <queued|claimed|sending|sent|failed>
import { parseArgs } from 'node:util';
import type { OutboxStatus } from '../functions/router.js';
import { ownerSession, toEnv } from './lib.js';

const { values, positionals } = parseArgs({ options: { env: { type: 'string' } }, allowPositionals: true });
const [command, first, second] = positionals;
if (!first || !second || (command !== 'create' && command !== 'status')) {
  throw new Error('usage: outbox.ts [--env emulator|prod] create <to> <text> | status <id> <status>');
}

const { api } = await ownerSession(toEnv(values.env));
if (command === 'create') {
  console.log(await api.outbox.create.mutate({ to: first, text: second }));
} else {
  // The router's zod enum validates the status and answers BAD_REQUEST for anything else.
  console.log(await api.outbox.setStatus.mutate({ id: first, status: second as OutboxStatus }));
}
process.exit(0);
