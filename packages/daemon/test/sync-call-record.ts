// The stand-in's record of each sync call (F005): the app's calls to the bridge's tRPC router (/trpc), made through the
// bridge stand-in (support's switchableBridge), with when each was made, its body as sent and that body's size in
// bytes, the ROWIDs of the messages it carried, the Authorization header it carried (kept in memory, never logged), and
// how it was answered; a test may script how each of the app's next sync calls is answered (answerWith: with an HTTP
// error, or held: accepted and never answered or passed on), or have the stand-in itself answer them (`bridge`, e.g. answerOnceAsExpiredSession on SYNC_CALL_PATH). Every other bridge call passes through unrecorded. Also TSM004's setup for a scenario that reads that record (withRecordedLinkedApp).
import type { FetchLike } from '@modelcontextprotocol/client';
import type { MessageSyncPaths } from '../src/sync.js';
import {
  clearCloudCopy,
  JANE,
  linkOwner,
  switchableBridge,
  withLaunchedApp,
  withMacFixture,
  type FixtureChat,
  type LaunchedApp,
  type MacFixture,
  type SwitchableBridge,
  type TestKeychain,
} from './support.js';

const TRPC_PATH_PREFIX = '/trpc/';
/** The path of the app's sync call (sync.pushMessages on the bridge's tRPC router). */
export const SYNC_CALL_PATH = `${TRPC_PATH_PREFIX}sync.pushMessages`;
/** The safety poll, lengthened beyond the scenario (TSM004), so only the scenario's own steps start a sync pass. */
export const POLL_BEYOND_SCENARIO_MS = 10 * 60 * 1_000;

/**
 * One sync call the app made or tried: when (epoch ms), its body (the bytes as sent, as text) and its size in bytes,
 * the ROWIDs of the messages it carried, in order, its Authorization header (undefined when it carried none), and the
 * HTTP status it was answered with (undefined until it is answered, and for a call refused at the connection).
 */
export type SyncCall = {
  atMs: number;
  body: string;
  bytes: number;
  rowids: number[];
  authorization: string | undefined;
  status: number | undefined;
};
/** A sync call the stand-in holds: accepted, and never answered or passed on; it ends only when the app abandons it. */
export const HELD = 'held';
/**
 * How the stand-in answers the app's sync calls from when it is scripted: given each call's place among them (0 for the
 * first), an HTTP status (with no body) answers it without reaching the bridge, as a failing bridge
 * answers; HELD holds it, as a hung bridge does; undefined passes it on.
 */
export type SyncCallScript = (index: number) => number | typeof HELD | undefined;
/**
 * The fetch for the app's launch options, recording each sync call it passes on to the stand-in, the record so far,
 * and the script for how the app's sync calls are answered from now on (every one passes on until scripted).
 */
export type SyncCallRecord = { fetch: FetchLike; calls: SyncCall[]; answerWith(script: SyncCallScript): void };

/**
 * TSM004's recorded setup: the Mac fixture with its one-to-one iMessage chat with "+15551234567" (`jane`), the stand-in's
 * record of the app's sync calls, the stand-in itself (`bridge`), and the app launched with them (`options`) and linked
 * as the owner.
 */
export type RecordedLinkedApp = {
  mac: MacFixture;
  jane: FixtureChat;
  syncCalls: SyncCallRecord;
  bridge: SwitchableBridge;
  launched: LaunchedApp;
  keychain: TestKeychain;
  options: { messageSync: MessageSyncPaths; fetch: FetchLike };
};

/**
 * Runs the body with an empty cloud copy, the bridge behind its public address through the test's stand-in (which
 * records the app's sync calls), the Mac's Messages database holding a one-to-one iMessage chat with "+15551234567",
 * and the app linked as the owner, with the safety poll lengthened beyond the scenario and the scenario's own sync
 * settings (`messageSync`, e.g. a shortened sync call timeout).
 */
export async function withRecordedLinkedApp(
  body: (setup: RecordedLinkedApp) => Promise<void>,
  messageSync: Partial<MessageSyncPaths> = {},
): Promise<void> {
  await clearCloudCopy();
  const bridge = await switchableBridge();
  const syncCalls = recordSyncCalls(bridge);
  await withMacFixture(async (mac) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const options = { messageSync: { ...mac.appOptions.messageSync, pollMs: POLL_BEYOND_SCENARIO_MS, ...messageSync }, fetch: syncCalls.fetch };
    await withLaunchedApp(async (launched, keychain) => {
      await linkOwner(launched);
      await body({ mac, jane, syncCalls, bridge, launched, keychain, options });
    }, options);
  });
}

/** Records each sync call the app makes through this stand-in, in order. */
export function recordSyncCalls(bridge: SwitchableBridge): SyncCallRecord {
  const calls: SyncCall[] = [];
  let script: SyncCallScript = () => undefined;
  let scriptedFrom = 0;
  async function recordingFetch(url: string | URL, init?: RequestInit): Promise<Response> {
    if (!new URL(url).pathname.startsWith(TRPC_PATH_PREFIX)) return bridge.fetch(url, init);
    const body = String(init?.body ?? '');
    const authorization = new Headers(init?.headers).get('authorization') ?? undefined;
    const rowids = carriedRowids(body);
    const call: SyncCall = { atMs: Date.now(), body, bytes: Buffer.byteLength(body), rowids, authorization, status: undefined };
    const scripted = script(calls.push(call) - 1 - scriptedFrom);
    if (scripted === HELD) return abandoned(init?.signal);
    const answer = scripted === undefined ? await bridge.fetch(url, init) : new Response(null, { status: scripted });
    call.status = answer.status;
    return answer;
  }
  function answerWith(next: SyncCallScript): void {
    script = next;
    scriptedFrom = calls.length;
  }
  return { fetch: recordingFetch, calls, answerWith };
}

// A held call's answer: none; it rejects, as fetch does, once the app aborts the call.
function abandoned(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
}

// The ROWIDs of the messages a sync call's body carries (sync.pushMessages' input, as the app's tRPC client sends it).
function carriedRowids(body: string): number[] {
  const input = JSON.parse(body) as { messages?: { rowid?: unknown }[] };
  return (input.messages ?? []).map(({ rowid }) => Number(rowid));
}
