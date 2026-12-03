// The app's calls to the bridge's tRPC router (/trpc, F005), made as callBridge makes the REST calls: with the app's
// access token and API version, through the app's fetch. A refusal rejects as callBridge's do (ApiVersionMismatchError
// for another API version, BridgeRefusalError otherwise), so BridgeApp.withRenewedSession renews a 401 unchanged. The
// router is imported for its type only, so none of the bridge's code reaches the app.
import { createTRPCClient, httpLink, TRPCClientError } from '@trpc/client';
import { API_VERSION, API_VERSION_HEADER } from '../../function/src/api-contract.js';
import type { AppRouter, PushMessagesInput, PushMessagesResult, WipeResult } from '../../function/src/router.js';
import { bridgeRefusal, isRefusal, type BridgeCallOptions } from './link.js';

const TRPC_PATH = '/trpc';

/**
 * sync.pushMessages: stores these messages and their chats, and these updates and reactions (F006), in the bridge's
 * cloud copy; resolves with its counts: messages new, messages updated, messages reacted to, and items dropped. The
 * signal cancels the call (its fetch included), and once aborted no call is made, so a call abandoned during a session
 * renewal is not made again.
 */
export function pushMessages(options: BridgeCallOptions, input: PushMessagesInput, signal?: AbortSignal): Promise<PushMessagesResult> {
  return mutation(signal, () => bridgeClient(options).sync.pushMessages.mutate(input, { signal }));
}

/**
 * sync.wipe (F007): deletes up to 400 documents of the bridge's cloud copy, messages first, then chats; resolves with
 * how many it deleted and whether the copy is empty now. Cancelled by the signal as pushMessages is.
 */
export function wipeCloudCopy(options: BridgeCallOptions, signal?: AbortSignal): Promise<WipeResult> {
  return mutation(signal, () => bridgeClient(options).sync.wipe.mutate(undefined, { signal }));
}

// Makes the call unless the signal is aborted already; a refusal rejects as itself.
async function mutation<T>(signal: AbortSignal | undefined, call: () => Promise<T>): Promise<T> {
  try {
    signal?.throwIfAborted();
    return await call();
  } catch (error) {
    // The client wraps the refusal its fetch threw; the app's callers expect the refusal itself.
    const cause = error instanceof TRPCClientError ? (error.cause as unknown) : undefined;
    throw isRefusal(cause) ? cause : error;
  }
}

function bridgeClient({ bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: BridgeCallOptions) {
  return createTRPCClient<AppRouter>({
    links: [
      httpLink({
        url: new URL(TRPC_PATH, bridge.baseUrl).href,
        headers: { authorization: `Bearer ${accessToken}`, [API_VERSION_HEADER]: String(apiVersion) },
        fetch: async (url, init) => {
          const response = await bridgeFetch(String(url), init as RequestInit | undefined);
          if (!response.ok) throw await bridgeRefusal(response, apiVersion, TRPC_PATH);
          return response;
        },
      }),
    ],
  });
}
