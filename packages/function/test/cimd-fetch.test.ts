// F002 @TS009 support: the published identity (CIMD) fetch refuses a host that is or resolves to a
// non-public address (checked at connect time), a redirect, a document over the size cap, and a server
// that stalls past the timeout. Local servers on 127.0.0.1 stand in for the client's host: the guard is
// skipped only for a trusted origin (the emulator allowance), as it would refuse loopback.
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { type AddressInfo, isIP } from 'node:net';
import { expect, onTestFinished, test } from 'vitest';
import { fetchClientMetadataDocument, isPublicAddress, publicOnlyLookup } from '../src/oauth/clients.js';

type LookupResult = { address: unknown; family?: number };
type LocalServer = { origin: string; identityUrl: string; requests: () => number };

const IDENTITY_PATH = '/identity.json';
const CAP_BYTES = 16 * 1024;
const SHORT_TIMEOUT_MS = 100;
const LONG_TIMEOUT_MS = 10_000;

test.each([
  ['8.8.8.8', true],
  ['11.0.0.1', true],
  ['100.63.255.255', true],
  ['172.32.0.1', true],
  ['2606:4700:4700::1111', true],
  ['::ffff:8.8.8.8', true],
  ['0.0.0.0', false],
  ['10.0.0.1', false],
  ['100.64.0.1', false],
  ['127.0.0.1', false],
  ['169.254.169.254', false],
  ['172.16.0.1', false],
  ['172.31.255.255', false],
  ['192.168.1.1', false],
  ['192.0.0.8', false],
  ['198.18.0.1', false],
  ['198.19.255.255', false],
  ['224.0.0.1', false],
  ['255.255.255.255', false],
  ['::', false],
  ['::1', false],
  ['fc00::1', false],
  ['fd12:3456::1', false],
  ['fe80::1', false],
  ['febf::1', false],
  ['ff02::1', false],
  ['::ffff:10.0.0.1', false],
  ['::ffff:127.0.0.1', false],
  ['::ffff:a9fe:a9fe', false],
  ['not-an-address', false],
])('isPublicAddress(%s) is %s', (address, expected) => {
  expect(isPublicAddress(address)).toBe(expected);
});

test('the connect-time lookup refuses a host name that resolves to a loopback address', async () => {
  await expect(lookup('localhost', { all: true })).rejects.toThrow(/non-public address/);
});

test('the connect-time lookup passes a public address through in either answer shape', async () => {
  await expect(lookup('93.184.216.34', {})).resolves.toEqual({ address: '93.184.216.34', family: 4 });
  await expect(lookup('93.184.216.34', { all: true })).resolves.toEqual({ address: [{ address: '93.184.216.34', family: 4 }] });
});

test('fetches a published identity from a trusted origin', async () => {
  const server = await serve((request, response) => sendDocument(response, identityUrlOf(request)));

  const client = await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin });

  expect(client).toMatchObject({ client_id: server.identityUrl, client_name: 'Local test client' });
});

test('refuses a published identity on a literal loopback address without connecting', async () => {
  const server = await serve((request, response) => sendDocument(response, identityUrlOf(request)));

  expect(await fetchClientMetadataDocument(server.identityUrl)).toBeUndefined();
  expect(server.requests()).toBe(0);
});

// Node connects to an IP-literal host without the lookup hook, so a bracketed IPv6 literal (incl. an
// IPv4-mapped one) must be refused by the literal check itself.
test.each([
  { listenHost: '::1', urlHost: '[::1]' },
  { listenHost: '127.0.0.1', urlHost: '[::ffff:127.0.0.1]' },
])('refuses a published identity on the bracketed IPv6 literal $urlHost without connecting', async ({ listenHost, urlHost }) => {
  const server = await serve((request, response) => sendDocument(response, identityUrlOf(request)), listenHost);
  const identityUrl = `http://${urlHost}:${new URL(server.origin).port}${IDENTITY_PATH}`;

  expect(await fetchClientMetadataDocument(identityUrl)).toBeUndefined();
  expect(server.requests()).toBe(0);
});

test('refuses a published identity whose host name resolves to loopback without connecting', async () => {
  const server = await serve((request, response) => sendDocument(response, identityUrlOf(request)));
  const identityUrl = server.identityUrl.replace('127.0.0.1', 'localhost');

  expect(await fetchClientMetadataDocument(identityUrl)).toBeUndefined();
  expect(server.requests()).toBe(0);
});

test('refuses a published identity whose server never answers within the timeout', async () => {
  const server = await serve(() => {});

  expect(await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin, timeoutMs: SHORT_TIMEOUT_MS })).toBeUndefined();
});

test('refuses a published identity whose document stalls mid-body past the timeout', async () => {
  const server = await serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"client_id":');
  });

  expect(await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin, timeoutMs: SHORT_TIMEOUT_MS })).toBeUndefined();
});

test('refuses a valid published identity streamed past the size cap', async () => {
  const server = await serve((request, response) => {
    const body = JSON.stringify(identityDocument(identityUrlOf(request), { padding: 'x'.repeat(CAP_BYTES) }));
    response.writeHead(200, { 'content-type': 'application/json' });
    for (let offset = 0; offset < body.length; offset += 1024) response.write(body.slice(offset, offset + 1024));
    response.end();
  });

  expect(await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin })).toBeUndefined();
});

test('refuses a published identity that declares a length over the size cap before reading it', async () => {
  const server = await serve((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(1024 * 1024) });
    response.flushHeaders();
  });
  const startedAt = Date.now();

  expect(await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin, timeoutMs: LONG_TIMEOUT_MS })).toBeUndefined();
  expect(Date.now() - startedAt).toBeLessThan(1_000);
});

test('refuses a published identity that redirects, even to a document valid for it', async () => {
  const server = await serve((request, response) => {
    if (request.url === IDENTITY_PATH) {
      response.writeHead(302, { location: '/moved.json' }).end();
      return;
    }
    sendDocument(response, new URL(IDENTITY_PATH, `http://${request.headers.host}`).href);
  });

  expect(await fetchClientMetadataDocument(server.identityUrl, { trustedOrigin: server.origin })).toBeUndefined();
  expect(server.requests()).toBe(1);
});

async function serve(handler: RequestListener, host = '127.0.0.1'): Promise<LocalServer> {
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve()).closeAllConnections()));
  const origin = `http://${isIP(host) === 6 ? `[${host}]` : host}:${(server.address() as AddressInfo).port}`;
  return { origin, identityUrl: `${origin}${IDENTITY_PATH}`, requests: () => requests };
}

function identityUrlOf(request: { url?: string; headers: { host?: string } }): string {
  return `http://${request.headers.host}${request.url}`;
}

function identityDocument(clientId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { client_id: clientId, client_name: 'Local test client', redirect_uris: ['http://127.0.0.1:7777/callback'], token_endpoint_auth_method: 'none', ...extra };
}

function sendDocument(response: ServerResponse, clientId: string): void {
  response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(identityDocument(clientId)));
}

function lookup(hostname: string, options: { all?: boolean }): Promise<LookupResult> {
  return new Promise((resolve, reject) => {
    publicOnlyLookup(hostname, options, (error, address, family) => (error ? reject(error) : resolve(family === undefined ? { address } : { address, family })));
  });
}
