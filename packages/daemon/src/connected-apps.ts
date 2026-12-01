// The owner's connected apps (F004): the bridge's list, fetched with the app's bridge access token, the revoke of one,
// and the view of the list the menu shows while linked. The token is sent only to the bridge and never logged.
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
const REVOKE_PATH = '/connected-apps/revoke';

/** GET /connected-apps; rejects with the bridge's refusal (an ApiVersionMismatchError for another API version). */
export async function fetchConnectedApps(options: ConnectedAppsOptions): Promise<ConnectedApp[]> {
  const response = await callBridge(options, CONNECTED_APPS_PATH);
  return ((await response.json()) as { apps: ConnectedApp[] }).apps;
}

/** POST /connected-apps/revoke for the app listed under this id; rejects with the bridge's refusal, as fetchConnectedApps does. */
export async function revokeConnectedApp(options: ConnectedAppsOptions, id: string): Promise<void> {
  await callBridge(options, REVOKE_PATH, { id });
}

/**
 * Calls the bridge at this path with the app's access token and API version: a GET carries the version in its query,
 * and a call with fields is a POST carrying them and the version as JSON. Rejects with the bridge's refusal.
 */
async function callBridge(
  { bridge, accessToken, fetch: bridgeFetch = fetch, apiVersion = API_VERSION }: ConnectedAppsOptions,
  path: string,
  fields?: Record<string, unknown>,
): Promise<Response> {
  const url = new URL(path, bridge.baseUrl);
  const authorization = `Bearer ${accessToken}`;
  if (fields === undefined) url.searchParams.set('apiVersion', String(apiVersion));
  const init: RequestInit =
    fields === undefined
      ? { headers: { authorization } }
      : { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ apiVersion, ...fields }) };
  const response = await bridgeFetch(url, init);
  if (!response.ok) throw await bridgeRefusal(response, apiVersion, path);
  return response;
}

/** The view after a failed fetch: a list already shown stays, marked as not refreshed; otherwise the load failed. */
export function failedView(previous: ConnectedAppsView | undefined): ConnectedAppsView {
  return previous?.kind === 'loaded' ? { ...previous, refreshFailed: true } : { kind: 'failed' };
}
