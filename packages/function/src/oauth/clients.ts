// The OAuth clients the bridge knows: self-registered (DCR) clients stored in `oauthClients`, and clients
// with a published identity (CIMD), whose metadata document is fetched from their URL client_id on demand.
// That fetch is the bridge reaching out to a URL a stranger chose, so it refuses hosts that are or resolve
// to a non-public address (checked when connecting, so a DNS answer cannot change after the check), any
// redirect, a document over 16 KiB, and a server slower than the timeout. The one exemption is the
// emulator allowance: under the Functions emulator, the bridge's own public origin (the Hosting emulator).
import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { once } from 'node:events';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { specTypeSchemas, type OAuthClientInformationFull, type OAuthClientMetadata } from '@modelcontextprotocol/server';
import { InvalidClientMetadataError, type OAuthRegisteredClientsStore } from '@modelcontextprotocol/server-legacy/auth';
import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';

export type CimdFetchOptions = {
  /** The one origin fetched without the address guard (the emulator allowance). */
  trustedOrigin?: string;
  /** Total time allowed to connect and read the document. */
  timeoutMs?: number;
};

type Env = Readonly<Record<string, string | undefined>>;
type FetchPlan = { guarded: boolean; timeoutMs: number };

// A self-registration that never completes a sign-in is deleted by Firestore TTL on `expireAt` after this
// long (scripts/deploy-policies.mjs); the first code exchange clears it.
const REGISTRATION_TTL_SECONDS = 24 * 60 * 60;
const CLIENTS_COLLECTION = 'oauthClients';
/**
 * At most this many self-registrations (DCR) may be waiting for their first sign-in at once: a cost guard on
 * the public /register. Counted, then written, outside a transaction, so concurrent registrations can overshoot
 * it slightly. A slot frees when its registration completes a sign-in or its expireAt passes.
 */
export const PENDING_REGISTRATION_CAP = 20;
const CIMD_FETCH_TIMEOUT_MS = 5_000;
// A metadata document is a few hundred bytes; 16 KiB leaves room for long names and many redirect URIs.
const CIMD_MAX_BYTES = 16 * 1024;
// Addresses a published identity must never reach: this-network, private, carrier-grade NAT, loopback,
// link-local, IETF protocol assignments, benchmarking, multicast and reserved; IPv6 unspecified, loopback,
// unique-local, link-local and multicast. BlockList also matches IPv4-mapped IPv6 against the IPv4 rules.
const NON_PUBLIC_SUBNETS: readonly (readonly [network: string, prefix: number, family: 'ipv4' | 'ipv6'])[] = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['224.0.0.0', 3, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
];
const NON_PUBLIC_ADDRESSES = new BlockList();
for (const [network, prefix, family] of NON_PUBLIC_SUBNETS) NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, family);

export class FirestoreClientsStore implements OAuthRegisteredClientsStore {
  constructor(
    private readonly db: Firestore,
    private readonly baseUrl: URL,
  ) {}

  // A revoked client is still found, so it can sign in again on the consent page (F004): its tokens are refused by version.
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    // A CIMD client is only read here, never recorded: /authorize is unauthenticated (see approvedClientRecord).
    if (isCimdClientId(clientId, this.baseUrl)) return fetchClientMetadataDocument(clientId, { trustedOrigin: emulatorOrigin(this.baseUrl) });
    const snapshot = await clientRef(this.db, clientId).get();
    return snapshot.exists ? (snapshot.get('client') as OAuthClientInformationFull) : undefined;
  }

  /**
   * What every code exchange merges into a client's record, once the owner has approved it: a used
   * self-registration no longer expires, the sign-in is recorded as the client's last consent (lastSeenAt) and
   * last use, a revoked client is signed in again at the token version its code was issued under (never a new
   * one: only a revoke moves it), and a CIMD client is recorded only now, so strangers cannot grow the collection
   * by pointing /authorize at URLs of their own. A sign-in for the base URL also makes the client the Mac app (macApp,
   * F009); any other sign-in leaves macApp as it is.
   */
  approvedClientRecord(client: OAuthClientInformationFull, tokenVersion: number, macApp = false): Record<string, unknown> {
    const signedIn = {
      expireAt: FieldValue.delete(),
      revokedAt: FieldValue.delete(),
      tokenVersion,
      lastSeenAt: FieldValue.serverTimestamp(),
      lastUsedAt: FieldValue.serverTimestamp(),
      ...(macApp ? { macApp: true } : {}),
    };
    if (!isCimdClientId(client.client_id, this.baseUrl)) return signedIn;
    return { ...signedIn, clientId: client.client_id, via: 'cimd', clientName: client.client_name ?? null };
  }

  async registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): Promise<OAuthClientInformationFull> {
    const full = client as OAuthClientInformationFull;
    if ((await this.pendingRegistrations()) >= PENDING_REGISTRATION_CAP) {
      console.warn(`oauth DCR refused: ${PENDING_REGISTRATION_CAP} registrations already waiting for a first sign-in`);
      throw new InvalidClientMetadataError('registration limit reached; try again later');
    }
    console.log(
      `oauth DCR: client=${full.client_id} name=${full.client_name ?? '-'} auth=${full.token_endpoint_auth_method ?? '(default)'} ` +
        `redirects=${full.redirect_uris.join(',')}`,
    );
    // Only a hash of the secret is stored; the client gets the secret once, in the registration reply, and
    // the token endpoint hashes the secret it presents (hashClientSecret). JSON round trip drops undefined
    // fields, which Firestore rejects.
    const stored = full.client_secret === undefined ? full : { ...full, client_secret: hashClientSecret(full.client_secret) };
    await clientRef(this.db, full.client_id).set({
      clientId: full.client_id,
      via: 'dcr',
      clientName: full.client_name ?? null,
      client: JSON.parse(JSON.stringify(stored)),
      createdAt: FieldValue.serverTimestamp(),
      expireAt: expiresAt(Date.now() / 1000 + REGISTRATION_TTL_SECONDS),
    });
    return full;
  }

  /** Self-registrations still waiting for their first sign-in. Only these carry an expireAt still ahead (a
   * sign-in clears it; CIMD records have none), so a single-field range needs no composite index. */
  private async pendingRegistrations(): Promise<number> {
    const query = clientsCollection(this.db).where('expireAt', '>', Timestamp.now());
    return (await query.count().get()).data().count;
  }
}

/** The `oauthClients` collection: one record per client the bridge knows. */
export function clientsCollection(db: Firestore) {
  return db.collection(CLIENTS_COLLECTION);
}

/** A client's `oauthClients` record, keyed by a hash of its client_id (CIMD ids are URLs). */
export function clientRef(db: Firestore, clientId: string) {
  return clientsCollection(db).doc(sha256Hex(clientId));
}

/** The Admin-only pointer to the Mac app's record, `{ recordId, designatedAt }` (A4): every Mac-app designation reads and
 * writes it in its transaction, so concurrent designations conflict and retry. Missing until the first Mac-app sign-in. */
export function macAppPointerRef(db: Firestore) {
  return db.collection('oauthMeta').doc('macApp');
}

/** Whether this is the form of a `clientRef` record id (a SHA-256 in hex). */
export function isClientRecordId(id: string): boolean {
  return /^[0-9a-f]{64}$/.test(id);
}

/** The form a self-registered client's secret is stored and compared in: its SHA-256, never the secret itself. */
export function hashClientSecret(clientSecret: string): string {
  return sha256Hex(clientSecret);
}

export function expiresAt(epochSeconds: number): Timestamp {
  return Timestamp.fromMillis(epochSeconds * 1000);
}

/**
 * Whether a client_id is a published identity URL (CIMD). Only https URLs, except under the Functions
 * emulator, where an http URL on exactly the bridge's own public origin (the Hosting emulator) also counts.
 */
export function isCimdClientId(clientId: string, baseUrl: URL, env: Env = process.env): boolean {
  if (clientId.startsWith('https://')) return true;
  const trustedOrigin = emulatorOrigin(baseUrl, env);
  return trustedOrigin !== undefined && URL.parse(clientId)?.origin === trustedOrigin;
}

/**
 * SEP-991 Client ID Metadata Document: the client_id is a URL (see isCimdClientId) serving the client's
 * metadata, which must declare that same client_id. Anything refused or invalid is undefined (an unknown client).
 */
export async function fetchClientMetadataDocument(clientId: string, options: CimdFetchOptions = {}): Promise<OAuthClientInformationFull | undefined> {
  const url = URL.parse(clientId);
  if (!url || url.pathname === '/') return undefined;
  try {
    const plan = { guarded: url.origin !== options.trustedOrigin, timeoutMs: options.timeoutMs ?? CIMD_FETCH_TIMEOUT_MS };
    return clientFromDocument(clientId, await readDocument(url, plan));
  } catch (error) {
    console.warn(`oauth CIMD fetch ${clientId} refused: ${String(error)}`);
    return undefined;
  }
}

/** Whether an IP address is on the public internet (see NON_PUBLIC_SUBNETS). Anything that is not an IP address is not. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return !NON_PUBLIC_ADDRESSES.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** dns.lookup for the identity fetch's connection: refuses a host if any address it resolves to is not public. */
export function publicOnlyLookup(...[hostname, options, callback]: Parameters<LookupFunction>): void {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const refused = addresses.find(({ address }) => !isPublicAddress(address));
    if (refused) return callback(new Error(`${hostname} resolves to non-public address ${refused.address}`), []);
    // dns.lookup reports an empty answer as ENOTFOUND, so there is always a first address here.
    const [first] = addresses;
    if (options.all || !first) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
}

/** Whether the function runs under the Functions emulator: the one gate for every emulator-only behavior. */
export function isFunctionsEmulator(env: Env = process.env): boolean {
  return env['FUNCTIONS_EMULATOR'] === 'true';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The bridge's own public origin when it runs under the Functions emulator: the emulator allowance. */
function emulatorOrigin(baseUrl: URL, env: Env = process.env): string | undefined {
  return isFunctionsEmulator(env) ? baseUrl.origin : undefined;
}

/** GETs the document as JSON on a fresh connection; a guarded fetch only connects to public addresses. */
async function readDocument(url: URL, { guarded, timeoutMs }: FetchPlan): Promise<unknown> {
  // An IP-literal host is connected to without a lookup, so it is checked here.
  const literal = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (guarded && isIP(literal) !== 0 && !isPublicAddress(literal)) throw new Error(`non-public address ${literal}`);
  const transport = url.protocol === 'https:' ? https : http;
  const request = transport.request(url, {
    agent: false,
    headers: { accept: 'application/json' },
    lookup: guarded ? publicOnlyLookup : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Once the response has arrived, failures surface on its stream; this keeps a late request error handled.
  request.on('error', () => {});
  request.end();
  try {
    const [response] = (await once(request, 'response')) as [IncomingMessage];
    return JSON.parse(await readCappedBody(response));
  } finally {
    request.destroy();
  }
}

/** A 2xx body of at most CIMD_MAX_BYTES. A redirect is refused, never followed. */
async function readCappedBody(response: IncomingMessage): Promise<string> {
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
  if (Number(response.headers['content-length'] ?? 0) > CIMD_MAX_BYTES) throw new Error(`declared length over ${CIMD_MAX_BYTES} bytes`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > CIMD_MAX_BYTES) throw new Error(`document over ${CIMD_MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function clientFromDocument(clientId: string, document: unknown): OAuthClientInformationFull | undefined {
  const parsed = specTypeSchemas.OAuthClientMetadata['~standard'].validate(document);
  const declaredId = (document as { client_id?: unknown } | null)?.client_id;
  if (parsed.issues || declaredId !== clientId) {
    console.warn(`oauth CIMD ${clientId}: invalid document (${parsed.issues ? parsed.issues.map((issue) => issue.message).join('; ') : 'client_id mismatch'})`);
    return undefined;
  }
  const metadata = parsed.value as OAuthClientMetadata;
  console.log(`oauth CIMD: client=${clientId} name=${metadata.client_name ?? '-'} redirects=${metadata.redirect_uris.join(',')}`);
  // A CIMD client has no secret, so the SDK's client authentication treats it as public.
  return { ...metadata, client_id: clientId };
}
