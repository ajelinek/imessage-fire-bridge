import { initTRPC, TRPCError } from '@trpc/server';
import { and, documentMatches, field, type BooleanExpression } from '@google-cloud/firestore/pipelines';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';

export const app = getApps()[0] ?? initializeApp();
export const db = getFirestore(app, 'bridge');

const OUTBOX_STATUSES = ['queued', 'claimed', 'sending', 'sent', 'failed'] as const;
const VOCABULARY = (
  'apple bridge candle dinner errand forest garage harbor island jacket kettle ladder meeting ' +
  'napkin orange parcel quartz ribbon saddle ticket umbrella violin window yogurt zipper pizza ' +
  'coffee train school doctor movie beach soccer birthday camera'
).split(' ');
const SEED_EPOCH_MS = Date.UTC(2020, 0, 1);

export type Context = { uid: string | null };

type AccessTokenVerifier = { verifyAccessToken(token: string): Promise<{ extra?: Record<string, unknown> }> };
let accessTokenVerifier: AccessTokenVerifier | undefined;

/** F001: lets tRPC accept the function's own OAuth access tokens (D02's daemon path). */
export function setAccessTokenVerifier(verifier: AccessTokenVerifier): void {
  accessTokenVerifier = verifier;
}

/**
 * Builds the request context from `Authorization: Bearer <token>`. The token is the function's OAuth
 * access token (F001) or, for the F000 scripts, a Firebase ID token.
 */
export async function createContext(authorization: string | undefined): Promise<Context> {
  const token = authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return { uid: null };
  try {
    const uid = (await accessTokenVerifier?.verifyAccessToken(token))?.extra?.['uid'];
    if (typeof uid === 'string') return { uid };
  } catch {
    // Not one of ours; try it as a Firebase ID token.
  }
  try {
    return { uid: (await getAuth(app).verifyIdToken(token)).uid };
  } catch {
    return { uid: null };
  }
}

const t = initTRPC.context<Context>().create();

// Any signed-in user is the owner. The lock is the Auth project itself: client sign-up is disabled
// (client.permissions.disabledUserSignup), so the only user is the one created in the console. The
// function must never mint a custom token for a UID other than the caller's, or it would create a
// second user that passes this check.
const ownerProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.uid) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return next({ ctx: { uid: ctx.uid } });
});

export const appRouter = t.router({
  auth: t.router({
    token: ownerProcedure.query(async ({ ctx }) => ({
      customToken: await getAuth(app).createCustomToken(ctx.uid, { owner: true }),
    })),
  }),
  outbox: t.router({
    create: ownerProcedure
      .input(z.object({ to: z.string().min(1), text: z.string().min(1) }))
      .mutation(async ({ input }) => {
        const now = FieldValue.serverTimestamp();
        const ref = await db.collection('outbox').add({ ...input, status: 'queued', createdAt: now, updatedAt: now });
        return { id: ref.id };
      }),
    setStatus: ownerProcedure
      .input(z.object({ id: z.string().min(1), status: z.enum(OUTBOX_STATUSES) }))
      .mutation(async ({ input }) => {
        await db.collection('outbox').doc(input.id).update({ status: input.status, updatedAt: FieldValue.serverTimestamp() });
        return { id: input.id };
      }),
  }),
  spike: t.router({
    seed: ownerProcedure
      .input(z.object({ start: z.number().int().min(0), count: z.number().int().min(1).max(20_000), chats: z.number().int().min(1) }))
      .mutation(async ({ input }) => {
        const startedAt = Date.now();
        const writer = db.bulkWriter();
        for (let n = input.start; n < input.start + input.count; n++) {
          void writer.set(db.collection('messages').doc(`msg-${n}`), syntheticMessage(n, input.chats));
        }
        await writer.close();
        return { written: input.count, ms: Date.now() - startedAt };
      }),
    wipe: ownerProcedure
      .input(z.object({ limit: z.number().int().min(1).max(20_000) }))
      .mutation(async ({ input }) => {
        const startedAt = Date.now();
        const snapshot = await db.collection('messages').select().limit(input.limit).get();
        const writer = db.bulkWriter();
        for (const doc of snapshot.docs) void writer.delete(doc.ref);
        await writer.close();
        return { deleted: snapshot.size, ms: Date.now() - startedAt };
      }),
  }),
  search: t.router({
    // Preview API, not supported by the emulator. `filter` picks where the chatId filter runs so the
    // spike can record which placement the backend accepts.
    query: ownerProcedure
      .input(
        z.object({
          q: z.string().min(1),
          chatId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).default(20),
          filter: z.enum(['inSearch', 'afterSearch']).default('inSearch'),
        }),
      )
      .query(async ({ input }) => {
        const startedAt = Date.now();
        const snapshot = await searchPipeline(input).execute();
        return { ids: snapshot.results.map((result) => result.id ?? ''), ms: Date.now() - startedAt };
      }),
  }),
});

export type AppRouter = typeof appRouter;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

type SearchInput = { q: string; chatId?: string | undefined; limit: number; filter: 'inSearch' | 'afterSearch' };

function searchPipeline({ q, chatId, limit, filter }: SearchInput) {
  const newestFirst = field('date').descending();
  const messages = db.pipeline().collection('messages');
  if (!chatId) return messages.search({ query: documentMatches(q), sort: newestFirst, limit });

  const inChat: BooleanExpression = field('chatId').equal(chatId);
  if (filter === 'inSearch') {
    return messages.search({ query: and(documentMatches(q), inChat), sort: newestFirst, limit });
  }
  return messages.search({ query: documentMatches(q) }).where(inChat).sort(newestFirst).limit(limit);
}

function syntheticMessage(n: number, chats: number) {
  const words = Array.from({ length: 8 }, (_, i) => VOCABULARY[(n * 7 + i * 13) % VOCABULARY.length]);
  return {
    chatId: `chat-${n % chats}`,
    body: `${words.join(' ')} tok${n}`,
    date: Timestamp.fromMillis(SEED_EPOCH_MS + n * 1000),
  };
}
