// F012 send core, with no bridge: TS102's target resolution from the Mac's chat.db (a fixture, sync-support's
// withMacFixture), the osascript call's argv and its failure note (TS103), and TS107's refusals of the owner-run script's
// argument check; F013's SMS send (TS003) and RCS confirmation (TS007). No send runs: osascript is a recording stand-in,
// and the argument check runs nothing.
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ChatDb } from '../src/chat-db.js';
import type { ProcessResult, RunProcess } from '../src/keychain.js';
import { textHash } from '../../function/src/api-contract.js';
import { confirmSent, OSASCRIPT, parseSendArgs, resolveSendTarget, sendViaMessages, SEND_USAGE } from '../src/send-core.js';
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
