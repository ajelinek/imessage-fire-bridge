// The owner's connected apps (F004): the bridge's list, fetched with the app's bridge access token, and the view of
// it the menu shows while linked. The token is sent only to the bridge and never logged.
import type { FetchLike } from '@modelcontextprotocol/client';
import { API_VERSION, type ConnectedApp } from '../../function/src/api-contract.js';
import type { BridgeTarget } from './bridge.js';
import { bridgeRefusal } from './link.js';

export type { ConnectedApp };
/**
 * What the menu's Connected Apps section shows: the first fetch not back yet, that fetch failed, or the latest list
 * (with refreshFailed once a later fetch failed, until the next one succeeds).
 */
export type ConnectedAppsView = { kind: 'loading' } | { kind: 'failed' } | { kind: 'loaded'; apps: ConnectedApp[]; refreshFailed?: boolean };
export type ConnectedAppsOptions = {
  bridge: BridgeTarget;
  accessToken: string;
  /** The fetch for the bridge call; the global fetch when omitted. */
  fetch?: FetchLike;
  /** The API version the app tells the bridge it speaks; the shared API_VERSION when omitted. */
  apiVersion?: number;
};

const CONNECTED_APPS_PATH = '/connected-apps';

/** GET /connected-apps; rejects with the bridge's refusal (an ApiVersionMismatchError for another API version). */
export async function fetchConnectedApps({ bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: ConnectedAppsOptions): Promise<ConnectedApp[]> {
  const url = new URL(CONNECTED_APPS_PATH, bridge.baseUrl);
  url.searchParams.set('apiVersion', String(apiVersion));
  const response = await bridgeFetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!response.ok) throw await bridgeRefusal(response, apiVersion, CONNECTED_APPS_PATH);
  return ((await response.json()) as { apps: ConnectedApp[] }).apps;
}

/** The view after a failed fetch: a list already shown stays, marked as not refreshed; otherwise the load failed. */
export function failedView(previous: ConnectedAppsView | undefined): ConnectedAppsView {
  return previous?.kind === 'loaded' ? { ...previous, refreshFailed: true } : { kind: 'failed' };
}
