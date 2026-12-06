// The app's typed client for the bridge's tRPC router (/trpc). The router is imported for its type only, so none of
// the bridge's code reaches the app.
import { createTRPCClientProxy, httpLink, TRPCClientError, TRPCUntypedClient, type TRPCClient, type TRPCRequestOptions } from '@trpc/client';
import { API_VERSION, API_VERSION_HEADER } from '../../function/src/api-contract.js';
import type { AppRouter } from '../../function/src/router.js';
import { bridgeRefusal, isRefusal, type BridgeCallOptions } from './link.js';

const TRPC_PATH = '/trpc';

/**
 * The bridge's procedures, called with the app's access token and API version through the app's fetch. A refusal
 * rejects as callBridge's do (ApiVersionMismatchError or BridgeRefusalError), so BridgeApp.withRenewedSession renews a
 * 401 unchanged; a call whose signal is already aborted is never made, so one abandoned during a renewal is not retried.
 */
export function bridgeTrpc(options: BridgeCallOptions): TRPCClient<AppRouter> {
  return createTRPCClientProxy(new BridgeClient(options));
}

class BridgeClient extends TRPCUntypedClient<AppRouter> {
  constructor({ bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: BridgeCallOptions) {
    super({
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

  override query(path: string, input?: unknown, opts?: TRPCRequestOptions): Promise<unknown> {
    return settle(opts, () => super.query(path, input, opts));
  }

  override mutation(path: string, input?: unknown, opts?: TRPCRequestOptions): Promise<unknown> {
    return settle(opts, () => super.mutation(path, input, opts));
  }
}

async function settle<T>(opts: TRPCRequestOptions | undefined, call: () => Promise<T>): Promise<T> {
  try {
    opts?.signal?.throwIfAborted();
    return await call();
  } catch (error) {
    // The client wraps the refusal its fetch threw; the app's callers expect the refusal itself.
    const cause = error instanceof TRPCClientError ? (error.cause as unknown) : undefined;
    throw isRefusal(cause) ? cause : error;
  }
}
