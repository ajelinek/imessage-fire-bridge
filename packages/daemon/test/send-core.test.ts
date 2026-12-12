// F012 send core, with no bridge: TS102's target resolution from the Mac's chat.db (a fixture, sync-support's
// withMacFixture), the osascript call's argv and its failure note (TS103), and TS107's refusals of the owner-run script's
// argument check; F013's SMS send (TS003) and RCS confirmation (TS007). F014: the method escalation for a new handle
// (TS001, TS003), the new-conversation send's argv, URL and preconditions (TS001, TS002, TS004, TS005), and the script's
// --method (TS007); its verify-then-press abort (ui_unverified), and matching by the normalized text hash. No send
// runs: osascript, ioreg and open are a recording stand-in, and the argument check runs nothing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ChatDb } from '../src/chat-db.js';
import type { ProcessResult, RunProcess } from '../src/keychain.js';
import { textHash } from '../../function/src/api-contract.js';
import { confirmSent, forcedSendTarget, IOREG, newConversationUrl, OPEN, OSASCRIPT, parseSendArgs, resolveSendTarget, sendViaMessages, SEND_USAGE } from '../src/send-core.js';
import { GROUP_MEMBER, JANE, withMacFixture, type MacFixture } from './support.js';

const SMS_ONLY = '+15552220000';
const BOTH_SERVICES = 'both@example.test';
const NO_CHAT = '+15559876543';
const TEXT = 'Running late, 10 min';
// What osascript prints when Messages refuses a send: it quotes the text and the target.
const REFUSED = { status: 1, stdout: '', stderr: `execution error: Messages got an error: Can’t send "${TEXT}" to ${JANE}. (-1728)\n` };

/** Runs the body with the fixture Mac's chat.db opened as the app opens it (read-only), and closes it after. */
async function withChatDb(body: (mac: MacFixture, chatDb: () => ChatDb) => void | Promise<void>): Promise<void> {
  await withMacFixture(async (mac) => {
    let opened: ChatDb | undefined;
    try {
      await body(mac, () => (opened ??= new ChatDb(join(mac.appOptions.messageSync.messagesDir, 'chat.db'))));
    } finally {
      opened?.close();
    }
  });
}

/** An osascript stand-in that records each call's argv (command first) and answers with this result. */
function recordingOsascript(result: ProcessResult): { run: RunProcess; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (command, args) => (calls.push([command, ...args]), result) };
}

const DONE = { status: 0, stdout: '', stderr: '' };
// ioreg's answer for the console session (-a, a plist): the screen locked, or not (the key absent).
const LOCKED = { ...DONE, stdout: '<plist version="1.0"><dict><key>IOConsoleUsers</key><array><dict><key>CGSSessionScreenIsLocked</key><true/></dict></array></dict></plist>' };
const UNLOCKED = { ...DONE, stdout: '<plist version="1.0"><dict><key>IOConsoleUsers</key><array><dict><key>kCGSSessionOnConsoleKey</key><true/></dict></array></dict></plist>' };

/** A stand-in for ioreg, open and osascript that records each call (command first) and answers ioreg and osascript so. */
function recordingMac(ioreg: ProcessResult, osascript: ProcessResult = DONE): { run: RunProcess; calls: string[][] } {
  const calls: string[][] = [];
  const answer = (command: string) => (command === IOREG ? ioreg : command === OSASCRIPT ? osascript : DONE);
  return { calls, run: async (command, args) => (calls.push([command, ...args]), answer(command)) };
}

test('a chat GUID goes to that chat, a handle with a one-to-one chat to that chat (iMessage first), and any other handle as a participant @TS102', () =>
  withChatDb((mac, chatDb) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const sms = mac.messages.oneToOneChat(SMS_ONLY, 'SMS');
    mac.messages.oneToOneChat(BOTH_SERVICES, 'SMS');
    const both = mac.messages.oneToOneChat(BOTH_SERVICES, 'iMessage');
    const group = mac.messages.groupChat([GROUP_MEMBER, JANE]);

    expect(resolveSendTarget(chatDb(), group.guid)).toEqual({ method: 'chat', target: group.guid });
    expect(resolveSendTarget(chatDb(), JANE)).toEqual({ method: 'chat', target: jane.guid });
    expect(resolveSendTarget(chatDb(), '(555) 123-4567')).toEqual({ method: 'chat', target: jane.guid });
    expect(resolveSendTarget(chatDb(), SMS_ONLY)).toEqual({ method: 'chat', target: sms.guid });
    expect(resolveSendTarget(chatDb(), 'Both@Example.test')).toEqual({ method: 'chat', target: both.guid });
    // A handle only in a group has no one-to-one chat.
    expect(resolveSendTarget(chatDb(), GROUP_MEMBER)).toEqual({ method: 'participant', target: GROUP_MEMBER });
    expect(resolveSendTarget(chatDb(), NO_CHAT)).toEqual({ method: 'participant', target: NO_CHAT });
    // After a failed chat attempt a handle goes as a participant; a chat GUID has nothing else to try.
    expect(resolveSendTarget(chatDb(), JANE, 'iMessage', 'chat')).toEqual({ method: 'participant', target: JANE });
    expect(resolveSendTarget(chatDb(), SMS_ONLY, 'SMS', 'chat')).toEqual({ method: 'participant', target: SMS_ONLY, service: 'SMS' });
    expect(resolveSendTarget(chatDb(), group.guid, 'iMessage', 'chat')).toEqual({ method: 'chat', target: group.guid });
  }));

test('a send passes the text and target to osascript only as argv, and its failure quotes neither @TS103 @TS106', async () => {
  const done = recordingOsascript({ status: 0, stdout: '', stderr: '' });
  await expect(sendViaMessages(done.run, { method: 'participant', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: true });
  const [[command, flag, script, endOfOptions, ...argv] = []] = done.calls;
  expect([command, flag, endOfOptions, argv]).toEqual([OSASCRIPT, '-e', '--', [TEXT, NO_CHAT]]);
  expect(script).not.toContain(TEXT);
  expect(script).not.toContain(NO_CHAT);

  const refused = recordingOsascript(REFUSED);
  const result = await sendViaMessages(refused.run, { method: 'chat', target: JANE, text: TEXT });
  expect(result).toEqual({ ok: false, error: 'osascript exit 1 (-1728)' });
});

test('an SMS send goes to the handle as a participant of the SMS account, argv only; a chat GUID stays its chat @TS003', async () => {
  await withChatDb((mac, chatDb) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const group = mac.messages.groupChat([GROUP_MEMBER, JANE]);
    expect(resolveSendTarget(chatDb(), '(555) 123-4567', 'SMS')).toEqual({ method: 'participant', target: JANE, service: 'SMS' });
    expect(resolveSendTarget(chatDb(), JANE, 'iMessage')).toEqual({ method: 'chat', target: jane.guid });
    expect(resolveSendTarget(chatDb(), group.guid, 'iMessage')).toEqual({ method: 'chat', target: group.guid });
  });

  const done = recordingOsascript({ status: 0, stdout: '', stderr: '' });
  await sendViaMessages(done.run, { method: 'participant', target: JANE, service: 'SMS', text: TEXT });
  await sendViaMessages(done.run, { method: 'participant', target: JANE, text: TEXT });
  const [[, , sms, smsEnd, ...smsArgv] = [], [, , imessage] = []] = done.calls;
  expect([smsEnd, smsArgv]).toEqual(['--', [TEXT, JANE]]);
  expect(sms).toContain('1st account whose service type = SMS');
  expect(sms).not.toContain(TEXT);
  expect(sms).not.toContain(JANE);
  expect(imessage).toContain('1st account whose service type = iMessage');
});

test('a send confirmed by an RCS row is matched as RCS @TS007', () =>
  withChatDb(async (mac, chatDb) => {
    const rcs = mac.messages.oneToOneChat(SMS_ONLY, 'RCS');
    const since = Date.now();
    const written = mac.messages.write(rcs, { text: TEXT, fromMe: true });
    const match = await confirmSent(chatDb(), { method: 'chat', target: rcs.guid, textHash: await textHash(TEXT), since, graceMs: 0 });
    expect(match).toEqual({ messageGuid: written.guid, error: 0, service: 'RCS' });
  }));

test('a handle with no chat goes as a participant, and after a failed participant or ui attempt in a new conversation @F014-TS001', () =>
  withChatDb((_mac, chatDb) => {
    expect(resolveSendTarget(chatDb(), NO_CHAT, 'iMessage', null)).toEqual({ method: 'participant', target: NO_CHAT });
    expect(resolveSendTarget(chatDb(), NO_CHAT, 'iMessage', 'chat')).toEqual({ method: 'participant', target: NO_CHAT });
    expect(resolveSendTarget(chatDb(), NO_CHAT, 'iMessage', 'participant')).toEqual({ method: 'ui', target: NO_CHAT });
    expect(resolveSendTarget(chatDb(), NO_CHAT, 'iMessage', 'ui')).toEqual({ method: 'ui', target: NO_CHAT });
    expect(resolveSendTarget(chatDb(), NO_CHAT, 'SMS', 'participant')).toEqual({ method: 'ui', target: NO_CHAT, service: 'SMS' });
  }));

test('a handle with a chat goes to it whatever the previous attempt, and a chat GUID never goes in a new conversation @F014-TS003', () =>
  withChatDb((mac, chatDb) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const group = mac.messages.groupChat([GROUP_MEMBER, JANE]);
    for (const lastMethod of ['participant', 'ui'] as const) {
      expect(resolveSendTarget(chatDb(), JANE, 'iMessage', lastMethod)).toEqual({ method: 'chat', target: jane.guid });
      expect(resolveSendTarget(chatDb(), group.guid, 'iMessage', lastMethod)).toEqual({ method: 'chat', target: group.guid });
      expect(resolveSendTarget(chatDb(), group.guid, 'SMS', lastMethod)).toEqual({ method: 'chat', target: group.guid });
    }
  }));

test('an SMS send to a handle with an SMS chat goes to that chat whatever the previous attempt; iMessage keeps its order @F014-TS003', () =>
  withChatDb((mac, chatDb) => {
    const sms = mac.messages.oneToOneChat(SMS_ONLY, 'SMS');
    const bothIMessage = mac.messages.oneToOneChat(BOTH_SERVICES, 'iMessage');
    const bothSms = mac.messages.oneToOneChat(BOTH_SERVICES, 'SMS');
    mac.messages.oneToOneChat(JANE, 'iMessage');
    for (const lastMethod of [null, 'participant', 'ui'] as const) {
      expect(resolveSendTarget(chatDb(), SMS_ONLY, 'SMS', lastMethod)).toEqual({ method: 'chat', target: sms.guid });
      expect(resolveSendTarget(chatDb(), BOTH_SERVICES, 'SMS', lastMethod)).toEqual({ method: 'chat', target: bothSms.guid });
      expect(resolveSendTarget(chatDb(), BOTH_SERVICES, 'iMessage', lastMethod)).toEqual({ method: 'chat', target: bothIMessage.guid });
      expect(resolveSendTarget(chatDb(), SMS_ONLY, 'iMessage', lastMethod)).toEqual({ method: 'chat', target: sms.guid });
    }
    // Jane has only an iMessage chat, so an SMS send to her still goes as a participant, then in a new conversation.
    expect(resolveSendTarget(chatDb(), JANE, 'SMS', null)).toEqual({ method: 'participant', target: JANE, service: 'SMS' });
    expect(resolveSendTarget(chatDb(), JANE, 'SMS', 'participant')).toEqual({ method: 'ui', target: JANE, service: 'SMS' });
  }));

test('a new-conversation send checks the screen, opens an imessage: URL with the text, then verifies and presses Return, argv only @F014-TS001', async () => {
  const mac = recordingMac(UNLOCKED);
  await expect(sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: true });
  const [ioreg, open, [command, flag, script = '', endOfOptions, ...argv] = []] = mac.calls;
  expect(ioreg).toEqual([IOREG, '-n', 'Root', '-d1', '-a']);
  expect(open).toEqual([OPEN, `imessage:${NO_CHAT}?body=${encodeURIComponent(TEXT)}`]);
  expect([command, flag, endOfOptions]).toEqual([OSASCRIPT, '-e', '--']);
  expect(argv).toEqual([expect.stringMatching(/^\d+$/), NO_CHAT, TEXT]);
  // The script presses Return only once Messages is frontmost and its front window has the focused compose field holding
  // exactly the text and a recipient that is the handle; else it raises its own error number, pressing nothing.
  for (const part of ['tell application "Messages" to activate', 'frontmost', 'entire contents of front window', 'AXFocused', 'considering case', 'number 9001', 'keystroke return']) expect(script).toContain(part);
  // The recipient is another element whose value is the whole handle (an email's in any case): a sidebar preview, or a
  // longer handle that holds this one (ann@x.com in joann@x.com), does not count.
  expect(script).toMatch(/ignoring case\s+if \(value of anElement as text\) is wantedHandle then set recipientFound to true\s+end ignoring/);
  expect(script).not.toContain('contains wantedHandle');
  expect(script).not.toContain(TEXT);
  expect(script).not.toContain(NO_CHAT);
  // Inside the System Events tell, "focused" compiles as a UI element property, not a local variable.
  expect(script).not.toMatch(/\b(set|if) focused\b/);
  expect(mac.calls).toHaveLength(3);
});

test('a new conversation the script cannot verify fails as ui_unverified, quoting nothing @errorPath', async () => {
  const mac = recordingMac(UNLOCKED, { status: 1, stdout: '', stderr: 'execution error: The new conversation could not be verified. (9001)\n' });
  await expect(sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: false, error: 'osascript exit 1 (9001)', reason: 'ui_unverified' });
});

test('a new conversation carries the text as it is hashed: NFC, LF line endings, no trailing white space, in its URL and its verification', async () => {
  const mac = recordingMac(UNLOCKED);
  await sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, text: 'Café at 7\r\nsee you \n' });
  const normalized = 'Café at 7\nsee you';
  expect(mac.calls[1]).toEqual([OPEN, `imessage:${NO_CHAT}?body=${encodeURIComponent(normalized)}`]);
  expect(mac.calls[2]?.slice(-2)).toEqual([NO_CHAT, normalized]);
});

test('a sent row whose text differs from the request\'s only in line endings, trailing white space or Unicode form confirms it', () =>
  withChatDb(async (mac, chatDb) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    const since = Date.now();
    const written = mac.messages.write(jane, { text: 'Café at 7\r\nsee you\n', fromMe: true });
    const match = await confirmSent(chatDb(), { method: 'chat', target: jane.guid, textHash: await textHash('Café at 7\nsee you'), since, graceMs: 0 });
    expect(match).toEqual({ messageGuid: written.guid, error: 0, service: 'iMessage' });
  }));

test('a new-conversation send by SMS opens an sms: URL @F014-TS002', async () => {
  const mac = recordingMac(UNLOCKED);
  await sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, service: 'SMS', text: TEXT });
  expect(mac.calls[1]).toEqual([OPEN, `sms:${NO_CHAT}?body=${encodeURIComponent(TEXT)}`]);
});

test('a locked screen opens nothing and presses nothing: screen_locked; an unreadable answer counts as unlocked @F014-TS004 @errorPath', async () => {
  const locked = recordingMac(LOCKED);
  await expect(sendViaMessages(locked.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: false, error: 'screen locked', reason: 'screen_locked' });
  expect(locked.calls.map(([command]) => command)).toEqual([IOREG]);

  const unreadable = recordingMac({ status: 1, stdout: '', stderr: 'ioreg: error' });
  await expect(sendViaMessages(unreadable.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: true });
  expect(unreadable.calls.map(([command]) => command)).toEqual([IOREG, OPEN, OSASCRIPT]);
});

test.each([
  { case: '-1719', stderr: 'execution error: System Events got an error: osascript is not allowed assistive access. (-1719)\n', error: 'osascript exit 1 (-1719)' },
  { case: '-25211', stderr: 'execution error: System Events got an error: osascript is not allowed to send keystrokes. (-25211)\n', error: 'osascript exit 1 (-25211)' },
  { case: 'the message alone', stderr: 'System Events got an error: osascript is not allowed assistive access.\n', error: 'osascript exit 1' },
])('a press-return refused for want of Accessibility ($case) fails as accessibility_denied @F014-TS005 @errorPath', async ({ stderr, error }) => {
  const mac = recordingMac(UNLOCKED, { status: 1, stdout: '', stderr });
  await expect(sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: false, error, reason: 'accessibility_denied' });
});

test('any other press-return failure is a plain Messages error, and quotes nothing @F014-TS005 @errorPath', async () => {
  const mac = recordingMac(UNLOCKED, REFUSED);
  await expect(sendViaMessages(mac.run, { method: 'ui', target: NO_CHAT, text: TEXT })).resolves.toEqual({ ok: false, error: 'osascript exit 1 (-1728)' });
});

test('an open that fails presses nothing, and its note names no error number or reason from what it printed @F014-TS005 @errorPath', async () => {
  // open may echo the URL, whose text can end like an AppleScript error number or read like a refused keystroke.
  const echoed = 'open failed for a URL whose text reads: not allowed assistive access (123)\n';
  const calls: string[][] = [];
  const run: RunProcess = async (command, args) => (calls.push([command, ...args]), command === OPEN ? { status: 1, stdout: '', stderr: echoed } : UNLOCKED);
  await expect(sendViaMessages(run, { method: 'ui', target: NO_CHAT, text: 'not allowed assistive access (123)' })).resolves.toEqual({ ok: false, error: 'open exit 1' });
  expect(calls.map(([command]) => command)).toEqual([IOREG, OPEN]);
});

test('a text with spaces, &, ?, # and emoji round-trips through the new-conversation URL @F014-TS007', () => {
  const text = 'Dinner at 7? Bring wine & cheese #friday 🍷 see you';
  const url = newConversationUrl('iMessage', NO_CHAT, text);
  const [, scheme, handle = '', body = ''] = /^(imessage|sms):([^?]*)\?body=(.*)$/.exec(url) ?? [];
  expect(scheme).toBe('imessage');
  expect(body).not.toMatch(/[ &?#]/);
  expect([decodeURIComponent(handle), decodeURIComponent(body)]).toEqual([NO_CHAT, text]);
  expect(newConversationUrl('SMS', NO_CHAT, text).startsWith('sms:')).toBe(true);
});

test('the new-conversation URL keeps the handle\'s + and @ literal and encodes its other reserved characters @F014-TS007', () => {
  expect(newConversationUrl('SMS', NO_CHAT, 'hi')).toBe(`sms:${NO_CHAT}?body=hi`);
  expect(newConversationUrl('iMessage', 'jane@example.test', 'hi')).toBe('imessage:jane@example.test?body=hi');
  expect(newConversationUrl('iMessage', 'a&b?c#d/e%f@example.test', 'hi')).toBe('imessage:a%26b%3Fc%23d%2Fe%25f@example.test?body=hi');
});

// A text osascript would otherwise read as an option: "-e…" would compile as one more script statement.
test.each([
  { case: 'starts with -e', text: '-eproperty p : (do shell script "touch injected")' },
  { case: 'starts with --', text: '-- see you at 6' },
])('a text that $case reaches osascript as argv after "--", never as an option @TS106 @errorPath', async ({ text }) => {
  const done = recordingOsascript({ status: 0, stdout: '', stderr: '' });
  await sendViaMessages(done.run, { method: 'chat', target: JANE, text });
  const [[, , script] = []] = done.calls;
  expect(done.calls).toEqual([[OSASCRIPT, '-e', script, '--', text, JANE]]);
});

// @TS107's Examples: arguments the owner-run script refuses, and why.
const REFUSALS: { case: string; args: string[]; why: string }[] = [
  { case: 'without --yes', args: ['--', '--to', JANE, '--text', TEXT], why: 'add --yes' },
  { case: 'with --to missing', args: ['--', '--text', TEXT, '--yes'], why: '--to and --text are both required' },
  { case: 'with --text missing', args: ['--', '--to', JANE, '--yes'], why: '--to and --text are both required' },
  { case: 'with an empty --text', args: ['--to', JANE, '--text', '  ', '--yes'], why: '--to and --text are both required' },
  { case: 'with --to that is no recipient', args: ['--to', 'nobody', '--text', TEXT, '--yes'], why: 'no handle or chat GUID' },
  { case: 'with an unknown argument', args: ['--to', JANE, '--text', TEXT, '--yes', '--force'], why: 'unknown or malformed' },
  { case: 'with an unknown --method', args: ['--to', JANE, '--text', TEXT, '--yes', '--method', 'url'], why: '--method is chat, participant or ui' },
  { case: 'with --method but without --yes', args: ['--to', JANE, '--text', TEXT, '--method', 'ui'], why: 'add --yes' },
  { case: 'with --method participant to a chat GUID', args: ['--to', 'iMessage;-;+15551234567', '--text', TEXT, '--yes', '--method', 'participant'], why: 'needs a handle' },
];

test.each(REFUSALS)('the owner-run script refuses to send $case @TS107 @errorPath', ({ args, why }) => {
  const parsed = parseSendArgs(args);
  expect(parsed.ok).toBe(false);
  expect(parsed.ok ? '' : parsed.error).toContain(why);
  expect(parsed.ok ? '' : parsed.error).toContain(SEND_USAGE);
});

test('the owner-run script sends only with --to, --text and --yes, as pnpm passes them @TS107', () => {
  expect(parseSendArgs(['--', '--to', JANE, '--text', TEXT, '--yes'])).toEqual({ ok: true, to: JANE, text: TEXT });
});

test.each(['chat', 'participant', 'ui'] as const)('the owner-run script takes --method %s, forcing that method @F014-TS007', (method) => {
  expect(parseSendArgs(['--', '--to', JANE, '--text', TEXT, '--yes', '--method', method])).toEqual({ ok: true, to: JANE, text: TEXT, method });
});

test('a forced method sends to a handle as asked, and the chat method only to a chat there is @F014-TS007 @errorPath', () =>
  withChatDb((mac, chatDb) => {
    const jane = mac.messages.oneToOneChat(JANE, 'iMessage');
    expect(forcedSendTarget(chatDb(), JANE, 'ui')).toEqual({ method: 'ui', target: JANE });
    expect(forcedSendTarget(chatDb(), JANE, 'participant')).toEqual({ method: 'participant', target: JANE });
    expect(forcedSendTarget(chatDb(), JANE, 'chat')).toEqual({ method: 'chat', target: jane.guid });
    expect(forcedSendTarget(chatDb(), jane.guid, 'chat')).toEqual({ method: 'chat', target: jane.guid });
    expect(() => forcedSendTarget(chatDb(), NO_CHAT, 'chat')).toThrow('no one-to-one chat');
  }));

// Node 22.17's node:sqlite refuses numbered parameters (?1, ?2) bound by position ("column index out of range"), while
// Electron's Node 24 accepts them, so a query could pass in the app and fail on the Node 22 the setup guide names.
// Every node:sqlite query takes plain ? parameters, repeating an argument where the query uses it twice.
test('every node:sqlite query takes plain ? parameters, which each supported Node binds by position', () => {
  for (const file of ['chat-db.ts', 'contacts.ts']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    expect(source.match(/\?\d+/g) ?? [], file).toEqual([]);
  }
});
