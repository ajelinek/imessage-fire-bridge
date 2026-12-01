// F005 TSM005, refused sync calls: a sync call the test sends straight to the bridge's public address (a tRPC
// sync.pushMessages call, as the app's tRPC client makes it) without a token the bridge accepts for the app, or at an
// API version other than the bridge's, is refused before it is read: the cloud copy is unchanged, the bridge logs no
// "sync pushed" line, and the linked app's own syncing carries on (TS015). A sync call with the app's test token that
// is invalid, malformed or over 1,200 KiB is refused (400 or 413) and writes nothing, and neither the answer nor the
// bridge's log quotes any of its content, while a following 100,000-character text is stored whole (TS016). The Mac
// is a fixture (sync-call-record's TSM004 setup, with the safety poll lengthened beyond the scenario); the cloud copy
// is read as an administrator.
import { randomInt, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { API_VERSION, API_VERSION_HEADER, INCOMPATIBLE_API_VERSION_ERROR, INCOMPATIBLE_API_VERSION_STATUS, MAX_TEXT_LENGTH } from '../../function/src/api-contract.js';
import type { PushMessagesInput } from '../../function/src/router.js';
import {
  clientRecordId,
  connectWith,
  expectNotSignedIn,
  jwtPayload,
  longLivedCopy,
  ownerIdToken,
  PUBLIC_BASE_URL,
  requestRevoke,
} from '../../function/test/support.js';
import { bridgeLogLinesWithin, bridgeLogSize, CLAUDE_ID, cloudCopy, signIn, storedTokens, SYNC_PUSHED_PREFIX, syncedWithinBudget } from './support.js';
import { withRecordedLinkedApp } from './sync-call-record.js';

/** The access tokens a row picks its credential from: the app's test token and Claude Code's (for the bridge's MCP address). */
type HeldTokens = { app: string; claudeCode: string };
/** The credential a test's sync call is sent with: a bearer token (none when absent) and the API version header's text. */
type SyncCredential = { accessToken?: string; apiVersion: string };
/** One row of @TS015's examples: the credential the test's sync call carries, and the answer the bridge gives it. */
type Refusal = {
  credential: string;
  answer: string;
  credentialFrom: (tokens: HeldTokens) => Promise<SyncCredential>;
  expectAnswer: (response: Response) => Promise<void>;
};

// Where the app's tRPC client sends sync.pushMessages.
const SYNC_CALL_PATH = '/trpc/sync.pushMessages';
// "A lifetime longer than the scenario" for the test's minted tokens: the emulator's own access tokens last 5 seconds.
const TEST_TOKEN_LIFETIME_S = 10 * 60;
const BRIDGE_VERSION = String(API_VERSION);

const notSignedIn = async (response: Response): Promise<void> => expectNotSignedIn(response);

async function apiMismatch(response: Response): Promise<void> {
  expect(response.status).toBe(INCOMPATIBLE_API_VERSION_STATUS);
  expect(await response.json()).toMatchObject({ error: INCOMPATIBLE_API_VERSION_ERROR, apiVersion: API_VERSION });
}

async function badRequest(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_request' });
}

const REFUSALS: Refusal[] = [
  {
    credential: "no access token, at the bridge's API version",
    answer: 'not signed in (401)',
    credentialFrom: async () => ({ apiVersion: BRIDGE_VERSION }),
    expectAnswer: notSignedIn,
  },
  {
    credential: "Claude Code's access token for the bridge's MCP address, at the bridge's API version",
    answer: 'not signed in (401)',
    credentialFrom: async ({ claudeCode }) => ({ accessToken: claudeCode, apiVersion: BRIDGE_VERSION }),
    expectAnswer: notSignedIn,
  },
  {
    credential: "the access token of an app the owner revoked, at the bridge's API version",
    answer: 'not signed in (401)',
    credentialFrom: async ({ app }) => ({ accessToken: await revokedAppToken(app), apiVersion: BRIDGE_VERSION }),
    expectAnswer: notSignedIn,
  },
  {
    credential: "the app's test token, at an API version one above the bridge's",
    answer: "an API mismatch (409 incompatible_api_version) naming the bridge's version",
    credentialFrom: async ({ app }) => ({ accessToken: app, apiVersion: String(API_VERSION + 1) }),
    expectAnswer: apiMismatch,
  },
  {
    credential: "the app's test token, at an API version one below the bridge's",
    answer: "an API mismatch (409 incompatible_api_version) naming the bridge's version",
    credentialFrom: async ({ app }) => ({ accessToken: app, apiVersion: String(API_VERSION - 1) }),
    expectAnswer: apiMismatch,
  },
  {
    credential: "the app's test token, with an API version that is not a whole number",
    answer: 'a bad request (400 invalid_request)',
    credentialFrom: async ({ app }) => ({ accessToken: app, apiVersion: `${API_VERSION}.5` }),
    expectAnswer: badRequest,
  },
];

test.each(REFUSALS)('a sync call made with $credential is refused as $answer and writes nothing, while the app keeps syncing @TS015 @errorPath', async ({ credentialFrom, expectAnswer }) => {
  // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
  // And the owner's account exists and is enabled (the suite's emulator owner).
  // And the Mac's Messages database holds a one-to-one iMessage chat with "+15551234567".
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ mac, jane, keychain }) => {
    // The app's test token: its access token from the sign-in, re-signed to outlast the scenario.
    const app = await longLivedCopy((await storedTokens(keychain)).access_token, TEST_TOKEN_LIFETIME_S);
    // And "+15551234567" texted the owner "Before", which is in the cloud copy.
    const before = mac.messages.write(jane, { text: 'Before' });
    await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
    const stored = { messages: await cloudCopy('messages'), chats: await cloudCopy('chats') };
    expect([...stored.messages.keys()]).toEqual([before.guid]);
    expect([...stored.chats.keys()]).toEqual([jane.guid]);
    // And Claude Code is connected and holds an access token issued for the bridge's MCP address (its F002 sign-in).
    const claudeCode = (await signIn(CLAUDE_ID, await ownerIdToken())).access_token;

    // When the test sends a well-formed sync call of a new message in a new chat, with the row's credential.
    const credential = await credentialFrom({ app, claudeCode });
    const logOffset = await bridgeLogSize();
    const response = await sendSyncCall(credential, JSON.stringify(wellFormedSyncCall()));

    // Then the answer is the row's, given while the token it carried was still unexpired.
    await expectAnswer(response);
    if (credential.accessToken) expect(Number(jwtPayload(credential.accessToken)['exp']) * 1_000).toBeGreaterThan(Date.now());
    // And the bridge's log holds no "sync pushed" line for that call (read once it holds the call's request line).
    await bridgeLogLinesWithin(logOffset, (lines) => {
      expect(lines).toContainEqual(expect.stringContaining(`http POST ${SYNC_CALL_PATH} ${response.status} `));
      expect(lines.filter((line) => line.includes(SYNC_PUSHED_PREFIX))).toEqual([]);
    });
    // And the cloud copy holds only "Before" and its chat, both unchanged.
    expect(await cloudCopy('messages')).toEqual(stored.messages);
    expect(await cloudCopy('chats')).toEqual(stored.chats);

    // And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds.
    const next = mac.messages.write(jane, { text: 'After the refused call' });
    await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
  });
});

// @TS016: a refused call's content is sentinels, random strings each searched for by its every run of SENTINEL_RUN characters.
const SENTINEL_LENGTH = 24;
const SENTINEL_RUN = 8;
const SENTINEL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
// The bridge refuses a body over 1,200 KiB as too large, whatever it holds.
const BODY_LIMIT_BYTES = 1_200 * 1_024;
const OVERSIZED_MESSAGES = 13;
const TEXT_FIELD = '"text":"';
// A body that is not JSON is refused by the Functions runtime's own body parser, which logs the parse error, not the bridge.
const RUNTIME_PARSE_ERROR_LINE = 'SyntaxError: ';

/** The sentinels one sync call is made of, each kept as the text whose runs are searched for. */
class Sentinels {
  readonly #searched: string[] = [];

  /** A new sentinel. */
  next(): string {
    const value = randomSentinel();
    this.#searched.push(value);
    return value;
  }

  /** A text of this length repeating a new sentinel: its runs are those of one cycle of the sentinel, wrapping round. */
  text(length: number): string {
    const unit = randomSentinel();
    this.#searched.push(unit + unit.slice(0, SENTINEL_RUN - 1));
    return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
  }

  /** The runs of SENTINEL_RUN characters from any sentinel that this text holds. */
  runsIn(text: string): string[] {
    const runs = new Set(this.#searched.flatMap((value) => Array.from({ length: value.length - SENTINEL_RUN + 1 }, (_, start) => value.slice(start, start + SENTINEL_RUN))));
    const found = new Set<string>();
    for (let start = 0; start + SENTINEL_RUN <= text.length; start += 1) {
      const run = text.slice(start, start + SENTINEL_RUN);
      if (runs.has(run)) found.add(run);
    }
    return [...found];
  }
}

/**
 * One row of @TS016's examples: the problem with the test's sync call, the body that carries it, the answer's status, and
 * the line the refused call leaves in the bridge's log when not the bridge's request line (`http POST <path> <status> `).
 */
type Problem = { problem: string; status: number; body: (sentinels: Sentinels) => string; refusedLogLine?: string };

const PROBLEMS: Problem[] = [
  { problem: '201 messages', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { messages: 201 })) },
  { problem: 'no messages', status: 400, body: (s) => JSON.stringify({ ...sentinelSyncCall(s), messages: [] }) },
  { problem: 'a text of 100,001 characters', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { textLength: MAX_TEXT_LENGTH + 1 })) },
  { problem: 'a message on the service "Fax"', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { service: 'Fax' })) },
  { problem: 'a Messages ID that contains "/"', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { messageGuid: () => `${s.next()}/${s.next()}` })) },
  { problem: 'a body that is not valid JSON, cut off in the middle of a sentinel text', status: 400, body: cutOffBody, refusedLogLine: RUNTIME_PARSE_ERROR_LINE },
  { problem: 'a body over 1,200 KiB, made of 13 messages of 100,000 characters each and otherwise valid', status: 413, body: oversizedBody },
];

test.each(PROBLEMS)("a sync call with $problem is refused as $status, writes nothing, and neither the answer nor the bridge's log quotes any of it @TS016 @errorPath", async ({ status, body, refusedLogLine = `http POST ${SYNC_CALL_PATH} ${status} ` }) => {
  // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
  // And the owner's account exists and is enabled (the suite's emulator owner).
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ keychain }) => {
    // And the test holds the app's test token for the bridge's public address.
    const credential = { accessToken: await longLivedCopy((await storedTokens(keychain)).access_token, TEST_TOKEN_LIFETIME_S), apiVersion: BRIDGE_VERSION };

    // When the test sends, with the app's test token at the bridge's API version, the row's sync call, made of sentinels.
    const sentinels = new Sentinels();
    const logOffset = await bridgeLogSize();
    const response = await sendSyncCall(credential, body(sentinels));

    // Then the answer is the row's.
    const answer = await response.text();
    expect(response.status).toBe(status);
    // And the cloud copy holds no messages and no chats.
    expect([...(await cloudCopy('messages')).keys()]).toEqual([]);
    expect([...(await cloudCopy('chats')).keys()]).toEqual([]);

    // And a well-formed sync call of one message whose text is exactly 100,000 characters, sent next with the same token,
    // is stored with all 100,000 characters.
    const longText = new Sentinels().text(MAX_TEXT_LENGTH);
    expect(longText).toHaveLength(MAX_TEXT_LENGTH);
    expect((await sendSyncCall(credential, JSON.stringify(wellFormedSyncCall(longText)))).status).toBe(200);
    expect([...(await cloudCopy('messages')).values()].map(({ text }) => text)).toEqual([longText]);

    // And the bridge's log holds no "sync pushed" line for the refused call: its only one is the next call's, read once it
    // holds the refused call's line and the next call's request line follows that pushed line.
    const bridgeLog = await bridgeLogLinesWithin(logOffset, (lines) => {
      expect(lines).toContainEqual(expect.stringContaining(refusedLogLine));
      const pushedAt = lines.findIndex((line) => line.includes(SYNC_PUSHED_PREFIX));
      expect(lines.filter((line) => line.includes(SYNC_PUSHED_PREFIX))).toEqual([expect.stringContaining(`${SYNC_PUSHED_PREFIX} messages=1 chats=1 `)]);
      expect(lines.slice(pushedAt + 1)).toContainEqual(expect.stringContaining(`http POST ${SYNC_CALL_PATH} 200 `));
      return lines.join('\n');
    });
    // And neither the answer nor the bridge's log contains any part of any sentinel.
    expect(sentinels.runsIn(answer)).toEqual([]);
    expect(sentinels.runsIn(bridgeLog)).toEqual([]);
  });
});

/** A new random string of SENTINEL_LENGTH characters. */
function randomSentinel(): string {
  return Array.from({ length: SENTINEL_LENGTH }, () => SENTINEL_ALPHABET.charAt(randomInt(SENTINEL_ALPHABET.length))).join('');
}

/** The well-formed sync call's shape with sentinel texts, handles, names and Messages IDs: its message repeated `messages` times, varied as given. */
function sentinelSyncCall(
  s: Sentinels,
  { messages = 1, textLength = SENTINEL_LENGTH, service = 'iMessage', messageGuid = () => s.next() }: { messages?: number; textLength?: number; service?: string; messageGuid?: () => string } = {},
): { messages: object[]; chats: object[] } {
  const call = wellFormedSyncCall();
  const handle = s.next();
  const chatGuid = `iMessage;-;${handle}`;
  return {
    messages: call.messages.flatMap((message) =>
      Array.from({ length: messages }, (_, index) => ({ ...message, messageGuid: messageGuid(), chatGuid, rowid: message.rowid + index, senderHandle: handle, senderName: s.next(), service, text: s.text(textLength) })),
    ),
    chats: call.chats.map((chat) => ({ ...chat, chatGuid, displayName: s.next(), participants: [{ handle, name: s.next() }], participantHandles: [handle] })),
  };
}

/** A sentinel sync call's JSON, cut off halfway through its message's text. */
function cutOffBody(s: Sentinels): string {
  const json = JSON.stringify(sentinelSyncCall(s));
  return json.slice(0, json.indexOf(TEXT_FIELD) + TEXT_FIELD.length + SENTINEL_LENGTH / 2);
}

/** A sentinel sync call of OVERSIZED_MESSAGES messages of 100,000 characters each, otherwise valid: a body over 1,200 KiB. */
function oversizedBody(s: Sentinels): string {
  const body = JSON.stringify(sentinelSyncCall(s, { messages: OVERSIZED_MESSAGES, textLength: MAX_TEXT_LENGTH }));
  expect(Buffer.byteLength(body)).toBeGreaterThan(BODY_LIMIT_BYTES);
  return body;
}

/**
 * The access token of an app the owner revoked: another app signs in for the bridge's public address, its access token
 * is re-signed to outlast the scenario, and the owner revokes it as the Mac app's menu does (with the app's test token).
 */
async function revokedAppToken(appToken: string): Promise<string> {
  const other = await connectWith(await ownerIdToken(), PUBLIC_BASE_URL);
  const token = await longLivedCopy(other.tokens.access_token, TEST_TOKEN_LIFETIME_S);
  expect((await requestRevoke(appToken, clientRecordId(other.clientId))).status).toBe(200);
  return token;
}

/** A sync call of one new message (with this text) in a new one-to-one chat, as the app builds them from chat.db's rows. */
function wellFormedSyncCall(text = 'A refused text'): PushMessagesInput {
  const handle = `+1555${String(randomInt(10_000_000)).padStart(7, '0')}`;
  const chatGuid = `iMessage;-;${handle}`;
  const sentAt = Date.now();
  return {
    messages: [
      {
        messageGuid: randomUUID().toUpperCase(),
        chatGuid,
        rowid: randomInt(1_000_000, 2_000_000),
        isFromMe: false,
        senderHandle: handle,
        senderName: null,
        service: 'iMessage',
        text,
        isOtp: false,
        sentAt,
        deliveredAt: null,
        readAt: null,
        error: 0,
      },
    ],
    chats: [{ chatGuid, service: 'iMessage', isGroup: false, displayName: null, participants: [{ handle, name: null }], participantHandles: [handle], lastMessageAt: sentAt }],
  };
}

/** Sends this sync.pushMessages body straight to the bridge's public address, as the app's tRPC client does, with this credential. */
function sendSyncCall({ accessToken, apiVersion }: SyncCredential, body: string): Promise<Response> {
  return fetch(new URL(SYNC_CALL_PATH, PUBLIC_BASE_URL), {
    method: 'POST',
    headers: { 'content-type': 'application/json', [API_VERSION_HEADER]: apiVersion, ...(accessToken && { authorization: `Bearer ${accessToken}` }) },
    body,
  });
}
