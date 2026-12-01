// The test stand-in in front of the bridge's public address (switchable, failing, answering as an expired session or
// another API version, holding answers) and the counts of the calls the app made through it.
import { createServer } from 'node:net';
import type { FetchLike } from '@modelcontextprotocol/client';
import { compareApiVersions, INCOMPATIBLE_API_VERSION_ERROR, INCOMPATIBLE_API_VERSION_STATUS } from '../../function/src/api-contract.js';

/** The bridge's answers to one path, held: each call reaches the bridge, and only its answer waits for release(). */
export type HeldAnswers = {
  /** Resolves once the bridge has answered a call to the path (that answer still held). */
  answered: Promise<void>;
  /** The held answers reach the app, and later calls to the path are answered at once. */
  release(): void;
};
/**
 * The test stand-in in front of the bridge's public address: the app's bridge calls go through its fetch, and the
 * app asks its isOnline whether the Mac has a network.
 */
export type SwitchableBridge = {
  fetch: FetchLike;
  /** The path of every bridge call made through `fetch`, in order, whether it was answered or refused. */
  calledPaths: string[];
  /** Whether the Mac has a network: false from dropNetwork until restoreNetwork. */
  isOnline: () => boolean;
  /**
   * From now on every bridge call (or, given a path, only the calls to that path) is refused at the connection,
   * with no HTTP answer, as when the bridge is down.
   */
  stopAnswering(path?: string): void;
  /**
   * From now on every bridge call (or, given a path, only the calls to that path) is answered with this HTTP status
   * and a body that is not an OAuth error, without reaching the bridge, as a failing bridge answers.
   */
  failWith(status: number, path?: string): void;
  /**
   * From now on the calls to this path are answered as a bridge on this API version answers a call on another
   * (incompatible API version, naming its own), without reaching the bridge.
   */
  answerAsApiVersion(bridgeVersion: number, path: string): void;
  /**
   * The next call to this path is answered as the bridge answers an expired access token (401 invalid_token, with its
   * WWW-Authenticate challenge), without reaching the bridge; from then on every bridge call reaches the bridge again.
   */
  answerOnceAsExpiredSession(path: string): void;
  /** From now on the bridge's answers to calls to this path are held until released (HeldAnswers). */
  holdAnswers(path: string): HeldAnswers;
  /** From now on every bridge call reaches the bridge again. */
  answerAgain(): void;
  /** From now on the Mac has no network: every bridge call is refused at the connection, and isOnline() is false. */
  dropNetwork(): void;
  /** The network returns: isOnline() is true, and every bridge call reaches the bridge again. */
  restoreNetwork(): void;
};
/** How the bridge stand-in answers a bridge call it keeps from the bridge. */
type KeptCallAnswer = (target: URL, init?: RequestInit) => Promise<Response>;

/** The bridge's OAuth token endpoint (its authorization-server metadata's token_endpoint), where a refresh ends. */
export const TOKEN_ENDPOINT_PATH = '/token';
/** What a failing bridge answers instead of an OAuth error: a server error. */
export const SERVER_ERROR_STATUS = 503;
// The body a failing bridge (or a proxy in front of it) answers with: plain text, not an OAuth error.
const FAILING_BRIDGE_BODY = 'Service Unavailable';
// How the bridge's bearer check answers an app call whose access token has expired.
export const EXPIRED_SESSION_STATUS = 401;
const EXPIRED_SESSION_BODY = { error: 'invalid_token', error_description: 'Token has expired' };
const EXPIRED_SESSION_CHALLENGE = 'Bearer error="invalid_token", error_description="Token has expired"';

/**
 * A stand-in for the bridge's public address that the test can switch off: while off, each bridge call it refuses
 * goes to a loopback port nothing listens on, so it fails as a refused connection really does (or, while failing, is
 * answered with an HTTP error by the stand-in itself). The Auth and
 * Firestore emulators keep answering, since the app's Firebase traffic does not pass through this fetch. With the
 * network dropped, the Firebase traffic is not cut either: the app reaches none of it before a bridge call answers.
 */
export async function switchableBridge(): Promise<SwitchableBridge> {
  const refusingHost = `127.0.0.1:${await closedPort()}`;
  // The calls kept from the bridge, and how each of them is answered instead; none is kept until the test switches.
  let keeps: (target: URL) => boolean = () => false;
  let answerKept: KeptCallAnswer = refuseConnection;
  let online = true;
  const calledPaths: string[] = [];
  function bridgeFetch(url: string | URL, init?: RequestInit): Promise<Response> {
    const target = new URL(url);
    calledPaths.push(target.pathname);
    return keeps(target) ? answerKept(target, init) : fetch(url, init);
  }
  function keepFromBridge(path: string | undefined, answer: KeptCallAnswer): void {
    keeps = (target) => path === undefined || target.pathname === path;
    answerKept = answer;
  }
  function refuseConnection(target: URL, init?: RequestInit): Promise<Response> {
    target.host = refusingHost;
    return fetch(target, init);
  }
  function stopAnswering(path?: string): void {
    keepFromBridge(path, refuseConnection);
  }
  function answerAsApiVersion(bridgeVersion: number, path: string): void {
    keepFromBridge(path, (target, init) => {
      const update = compareApiVersions(requestedApiVersion(target, init), bridgeVersion);
      const body = { error: INCOMPATIBLE_API_VERSION_ERROR, update, apiVersion: bridgeVersion };
      return Promise.resolve(Response.json(body, { status: INCOMPATIBLE_API_VERSION_STATUS }));
    });
  }
  function answerAgain(): void {
    keeps = () => false;
  }
  function answerOnceAsExpiredSession(path: string): void {
    keepFromBridge(path, () => {
      answerAgain();
      const headers = { 'www-authenticate': EXPIRED_SESSION_CHALLENGE };
      return Promise.resolve(Response.json(EXPIRED_SESSION_BODY, { status: EXPIRED_SESSION_STATUS, headers }));
    });
  }
  function holdAnswers(path: string): HeldAnswers {
    let bridgeAnswered: () => void = () => {};
    let release: () => void = () => {};
    const answered = new Promise<void>((resolve) => (bridgeAnswered = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    keepFromBridge(path, async (target, init) => {
      const answer = await fetch(target, init);
      bridgeAnswered();
      await released;
      return answer;
    });
    return { answered, release };
  }
  return {
    fetch: bridgeFetch,
    calledPaths,
    isOnline: () => online,
    stopAnswering,
    failWith: (status, path) => keepFromBridge(path, () => Promise.resolve(new Response(FAILING_BRIDGE_BODY, { status }))),
    holdAnswers,
    answerAsApiVersion,
    answerOnceAsExpiredSession,
    answerAgain,
    dropNetwork() {
      online = false;
      stopAnswering();
    },
    restoreNetwork() {
      online = true;
      answerAgain();
    },
  };
}

/** The API version a bridge call says the app speaks: a GET carries it in its query, a POST in its JSON body. */
function requestedApiVersion(target: URL, init?: RequestInit): number {
  const inQuery = target.searchParams.get('apiVersion');
  return Number(inQuery ?? (JSON.parse(String(init?.body)) as { apiVersion: unknown }).apiVersion);
}

/** How many bridge-session refreshes (token requests) the app has sent through this stand-in so far. */
export function tokenRequestCount(bridge: SwitchableBridge): number {
  return callsTo(bridge, TOKEN_ENDPOINT_PATH);
}

/** How many calls the app has made to this path through the stand-in so far (answered or not). */
export function callsTo(bridge: SwitchableBridge, path: string): number {
  return bridge.calledPaths.filter((called) => called === path).length;
}

/** A loopback port nothing listens on: the OS assigns a free one, and it is closed again at once. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const address = server.address();
  await new Promise<void>((closed) => server.close(() => closed()));
  if (typeof address !== 'object' || address === null) throw new Error('the OS assigned no loopback port');
  return address.port;
}
