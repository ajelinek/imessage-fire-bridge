// F005 TSM005, refused sync calls: a sync call the test sends straight to the bridge's public address (a tRPC
// sync.pushMessages call, as the app's tRPC client makes it) without a token the bridge accepts for the app, or at an
// API version other than the bridge's, is refused before it is read: the cloud copy is unchanged, the bridge logs no
// "sync pushed" line, and the linked app's own syncing carries on (TS015). A sync call with the app's test token that
// is invalid, malformed or over 1,200 KiB is refused (400 or 413) and writes nothing, and neither the answer nor the
// bridge's log quotes any of its content, while a following 100,000-character text is stored whole (TS016); F008 TS011
// adds a call whose message carries attachments beyond the bridge's limits, refused the same way. The Mac
// is a fixture (sync-call-record's TSM004 setup, with the safety poll lengthened beyond the scenario); the cloud copy
// is read as an administrator.
import { expect, test } from 'vitest';
import {
  API_VERSION,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_CAPTION_LENGTH,
  MAX_MIME_TYPE_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TEXT_LENGTH,
} from '../../function/src/api-contract.js';
import { jwtPayload, ownerIdToken } from '../../function/test/support.js';
import { bridgeLogLinesWithin, bridgeLogSize, CLAUDE_ID, cloudCopy, signIn, SYNC_PUSHED_PREFIX, syncedWithinBudget } from './support.js';
import { SENTINEL_LENGTH, Sentinels } from './sentinels.js';
import {
  API_MISMATCH,
  apiMismatch,
  BRIDGE_VERSION,
  CLAUDE_CODE_REFUSAL,
  NOT_SIGNED_IN,
  notSignedIn,
  otherAppBeforeLink,
  REVOKED_APP_REFUSAL,
  VERSION_BELOW_REFUSAL,
  type Refusal,
} from './refusal-support.js';
import { appTestCredential, appTestToken, expectNotPushed, sendSyncCall, sentinelSyncCall, SYNC_CALL_PATH, wellFormedSyncCall, withRecordedLinkedApp } from './sync-call-record.js';

async function badRequest(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: 'invalid_request' });
}

// @TS015's examples: the rows refusal-support shares with F007's refused wipe calls, and F005's own.
const REFUSALS: Refusal[] = [
  {
    credential: "no access token, at the bridge's API version",
    answer: NOT_SIGNED_IN,
    credentialFrom: async () => ({ apiVersion: BRIDGE_VERSION }),
    expectAnswer: notSignedIn,
  },
  CLAUDE_CODE_REFUSAL,
  REVOKED_APP_REFUSAL,
  {
    credential: "the app's test token, at an API version one above the bridge's",
    answer: API_MISMATCH,
    credentialFrom: async ({ app }) => ({ accessToken: app, apiVersion: String(API_VERSION + 1) }),
    expectAnswer: apiMismatch,
  },
  VERSION_BELOW_REFUSAL,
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
  // And another app signed in for the bridge's public address before the app links (so the app is the Mac app).
  const otherApp = await otherAppBeforeLink();
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ mac, jane, keychain }) => {
    // The app's test token: its access token from the sign-in, re-signed to outlast the scenario.
    const app = await appTestToken(keychain);
    // And "+15551234567" texted the owner "Before", which is in the cloud copy.
    const before = mac.messages.write(jane, { text: 'Before' });
    await syncedWithinBudget('messages', before.guid, before.writtenAtMs);
    const stored = { messages: await cloudCopy('messages'), chats: await cloudCopy('chats') };
    expect([...stored.messages.keys()]).toEqual([before.guid]);
    expect([...stored.chats.keys()]).toEqual([jane.guid]);
    // And Claude Code is connected and holds an access token issued for the bridge's MCP address (its F002 sign-in).
    const claudeCode = (await signIn(CLAUDE_ID, await ownerIdToken())).access_token;

    // When the test sends a well-formed sync call of a new message in a new chat, with the row's credential.
    const credential = await credentialFrom({ app, claudeCode, otherApp });
    const logOffset = await bridgeLogSize();
    const response = await sendSyncCall(credential, JSON.stringify(wellFormedSyncCall()));

    // Then the answer is the row's, given while the token it carried was still unexpired.
    await expectAnswer(response);
    if (credential.accessToken) expect(Number(jwtPayload(credential.accessToken)['exp']) * 1_000).toBeGreaterThan(Date.now());
    // And the bridge's log holds no "sync pushed" line for that call (read once it holds the call's request line).
    await expectNotPushed(logOffset, response);
    // And the cloud copy holds only "Before" and its chat, both unchanged.
    expect(await cloudCopy('messages')).toEqual(stored.messages);
    expect(await cloudCopy('chats')).toEqual(stored.chats);

    // And when "+15551234567" next texts the owner, that text reaches the cloud copy within 5 seconds.
    const next = mac.messages.write(jane, { text: 'After the refused call' });
    await syncedWithinBudget('messages', next.guid, next.writtenAtMs);
  });
});

// @TS016: a refused call's content is sentinels, random strings each searched for by its every run of SENTINEL_RUN
// characters.

// The bridge refuses a body over 1,200 KiB as too large, whatever it holds.
const BODY_LIMIT_BYTES = 1_200 * 1_024;
const OVERSIZED_MESSAGES = 13;
const TEXT_FIELD = '"text":"';
// A body that is not JSON is refused by the Functions runtime's own body parser, which logs the parse error, not the
// bridge.
const RUNTIME_PARSE_ERROR_LINE = 'SyntaxError: ';

/**
 * One row of @TS016's examples: the problem with the test's sync call, the body that carries it, the answer's status,
 * and the line the refused call leaves in the bridge's log when not the bridge's request line
 * (`http POST <path> <status> `).
 */
type Problem = { problem: string; status: number; body: (sentinels: Sentinels) => string; refusedLogLine?: string };
/** One attachment of a sentinel sync call's message (F008), with sentinel fields, varied as given. */
type SentinelAttachment = { guid?: string; name?: string; mimeType?: string; caption?: string };

const F005_PROBLEMS: Problem[] = [
  { problem: '201 messages', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { messages: 201 })) },
  { problem: 'no messages', status: 400, body: (s) => JSON.stringify({ ...sentinelSyncCall(s), messages: [] }) },
  { problem: 'a text of 100,001 characters', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { textLength: MAX_TEXT_LENGTH + 1 })) },
  { problem: 'a message on the service "Fax"', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { service: 'Fax' })) },
  { problem: 'a Messages ID that contains "/"', status: 400, body: (s) => JSON.stringify(sentinelSyncCall(s, { messageGuid: () => `${s.next()}/${s.next()}` })) },
  { problem: 'a body that is not valid JSON, cut off in the middle of a sentinel text', status: 400, body: cutOffBody, refusedLogLine: RUNTIME_PARSE_ERROR_LINE },
  { problem: 'a body over 1,200 KiB, made of 13 messages of 100,000 characters each and otherwise valid', status: 413, body: oversizedBody },
];
// F008 TS011: a message whose attachments the bridge refuses.
const ATTACHMENT_PROBLEMS: Problem[] = [
  { problem: '101 attachments on one message', status: 400, body: attachmentsBody(MAX_ATTACHMENTS_PER_MESSAGE + 1, () => ({})) },
  { problem: 'an attachment ID that contains "/"', status: 400, body: attachmentsBody(1, (s) => ({ guid: `${s.next()}/${s.next()}` })) },
  { problem: 'an attachment name of 1,001 characters', status: 400, body: attachmentsBody(1, (s) => ({ name: s.text(MAX_NAME_LENGTH + 1) })) },
  { problem: 'an attachment MIME type of 256 characters', status: 400, body: attachmentsBody(1, (s) => ({ mimeType: s.text(MAX_MIME_TYPE_LENGTH + 1) })) },
  { problem: 'an attachment caption of 4,001 characters', status: 400, body: attachmentsBody(1, (s) => ({ caption: s.text(MAX_CAPTION_LENGTH + 1) })) },
];
const PROBLEMS = [...F005_PROBLEMS.map((problem) => ({ ...problem, tag: '@TS016' })), ...ATTACHMENT_PROBLEMS.map((problem) => ({ ...problem, tag: '@F008-TS011' }))];

test.each(PROBLEMS)("a sync call with $problem is refused as $status, writes nothing, and neither the answer nor the bridge's log quotes any of it $tag @errorPath", async ({ status, body, refusedLogLine = `http POST ${SYNC_CALL_PATH} ${status} ` }) => {
  // Given the bridge is running on the emulator suite behind its public address, with an empty cloud copy.
  // And the owner's account exists and is enabled (the suite's emulator owner).
  // And the app is linked as the owner.
  await withRecordedLinkedApp(async ({ keychain }) => {
    // And the test holds the app's test token for the bridge's public address.
    const credential = await appTestCredential(keychain);

    // When the test sends, with the app's test token at the bridge's API version, the row's sync call, made of
    // sentinels.
    const sentinels = new Sentinels();
    const logOffset = await bridgeLogSize();
    const response = await sendSyncCall(credential, body(sentinels));

    // Then the answer is the row's.
    const answer = await response.text();
    expect(response.status).toBe(status);
    // And the cloud copy holds no messages and no chats.
    expect([...(await cloudCopy('messages')).keys()]).toEqual([]);
    expect([...(await cloudCopy('chats')).keys()]).toEqual([]);

    // And a well-formed sync call of one message whose text is exactly 100,000 characters, sent next with the same
    // token, is stored with all 100,000 characters.
    const longText = new Sentinels().text(MAX_TEXT_LENGTH);
    expect(longText).toHaveLength(MAX_TEXT_LENGTH);
    expect((await sendSyncCall(credential, JSON.stringify(wellFormedSyncCall(longText)))).status).toBe(200);
    expect([...(await cloudCopy('messages')).values()].map(({ text }) => text)).toEqual([longText]);

    // And the bridge's log holds no "sync pushed" line for the refused call: its only one is the next call's, read once
    // it holds the refused call's line and the next call's request line follows that pushed line.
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

/**
 * A sentinel sync call's JSON whose message carries this many attachments (F008), each of sentinel fields, varied as
 * given.
 */
function attachmentsBody(count: number, vary: (s: Sentinels) => SentinelAttachment): (s: Sentinels) => string {
  const attachment = (s: Sentinels): object => ({ guid: s.next(), name: s.next(), mimeType: 'image/jpeg', caption: s.next(), ...vary(s) });
  return (s) => JSON.stringify(sentinelSyncCall(s, { attachments: () => Array.from({ length: count }, () => attachment(s)) }));
}

/** A sentinel sync call's JSON, cut off halfway through its message's text. */
function cutOffBody(s: Sentinels): string {
  const json = JSON.stringify(sentinelSyncCall(s));
  return json.slice(0, json.indexOf(TEXT_FIELD) + TEXT_FIELD.length + SENTINEL_LENGTH / 2);
}

/**
 * A sentinel sync call of OVERSIZED_MESSAGES messages of 100,000 characters each, otherwise valid: a body over 1,200
 * KiB.
 */
function oversizedBody(s: Sentinels): string {
  const body = JSON.stringify(sentinelSyncCall(s, { messages: OVERSIZED_MESSAGES, textLength: MAX_TEXT_LENGTH }));
  expect(Buffer.byteLength(body)).toBeGreaterThan(BODY_LIMIT_BYTES);
  return body;
}
