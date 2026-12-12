// F014 TS001-TS005 (Mac side): a send to someone the owner has never texted still goes out. After the participant method
// fails for a handle with no chat, the next attempt opens a new conversation (an imessage: or sms: URL) and presses
// Return once Messages is verified to show it; a locked screen or missing Accessibility fails it with a reason the owner
// can act on, and a conversation that cannot be verified, or a script that fails once Return may have been pressed, ends
// it unconfirmed; once a chat exists, the chat method is used
// again. On the emulator bridge with a fixture Mac and the Messages stand-in (send-support.ts), so no test runs the real
// osascript, ioreg, open or System Events.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { IOREG, NEW_HANDLE, OPEN, OSASCRIPT, osascriptCalls, queueSend, sendArgs, sendStatus, statusReaches, STATUS_WAIT_MS, useSendSettings, withSendingApp, type OsascriptCall } from './send-support.js';

// Small send settings: 1 s doubling to 2 s, 4 attempts, all as iMessage unless a test says otherwise.
const SMALL = { backoffBaseSeconds: 1, backoffMaxSeconds: 2, maxAttempts: 4, imessageAttemptsBeforeSms: 4 };
const RETRY_MS = 2_000 + STATUS_WAIT_MS;

/** The commands the Messages stand-in ran, in order: osascript, ioreg or open. */
function commands(calls: OsascriptCall[]): string[] {
  return calls.map(({ command }) => command);
}

/** The URL each open call showed. */
function openedUrls(calls: OsascriptCall[]): string[] {
  return calls.filter(({ command }) => command === OPEN).map(({ args }) => args[0] ?? '');
}

test('a new handle whose participant send fails is sent in a new conversation on the next attempt @F014-TS001 @happyPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, and Messages failing the participant send.
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'sends'];

    // When a client queues a text to a handle the owner has never texted.
    const request = await queueSend(token, NEW_HANDLE);

    // Then the second attempt checks the screen, opens a new iMessage conversation with the text, verifies Messages shows
    // it (the delay, handle and text only as argv after "--"), presses Return, and its row confirms it.
    const sent = await statusReaches(token, request.requestId, 'sent', RETRY_MS);
    expect(commands(messages.calls)).toEqual([OSASCRIPT, IOREG, OPEN, OSASCRIPT]);
    expect(openedUrls(messages.calls)).toEqual([`imessage:${NEW_HANDLE}?body=${encodeURIComponent(request.text)}`]);
    const [participant, pressReturn] = osascriptCalls(messages);
    expect(participant?.args.slice(3)).toEqual([request.text, NEW_HANDLE]);
    expect(pressReturn?.args[2]).toBe('--');
    expect(pressReturn?.args.slice(3)).toEqual([expect.stringMatching(/^\d+$/), NEW_HANDLE, request.text]);
    expect(pressReturn?.args[1]).toContain('keystroke return');
    expect(pressReturn?.args[1]).not.toContain(request.text);
    expect(pressReturn?.args[1]).not.toContain(NEW_HANDLE);
    expect(sent).toMatchObject({
      reason: null,
      sentMessageGuid: messages.written[0]?.guid,
      attempts: [
        { n: 1, service: 'iMessage', method: 'participant', result: 'error' },
        { n: 2, service: 'iMessage', method: 'ui', result: 'sent' },
      ],
    });
  }),
);

test('an SMS attempt that reaches the new-conversation method opens an sms: URL @F014-TS002', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given one attempt as iMessage, and Messages failing both participant sends, as iMessage and then as SMS.
    await useSendSettings({ ...SMALL, imessageAttemptsBeforeSms: 1 });
    messages.plan = ['fails', 'fails', 'sends'];

    // When a client queues a text to a new handle.
    const request = await queueSend(token, NEW_HANDLE);

    // Then the switch to SMS starts again at the participant method, and the next SMS attempt opens a new SMS
    // conversation, whose row confirms it.
    const sent = await statusReaches(token, request.requestId, 'sent', 2 * RETRY_MS);
    expect(openedUrls(messages.calls)).toEqual([`sms:${NEW_HANDLE}?body=${encodeURIComponent(request.text)}`]);
    expect(sent.attempts).toMatchObject([
      { n: 1, service: 'iMessage', method: 'participant', result: 'error' },
      { n: 2, service: 'SMS', method: 'participant', result: 'error' },
      { n: 3, service: 'SMS', method: 'ui', result: 'sent' },
    ]);
  }),
);

test('once a chat exists for the handle, the chat method is used again after a failed participant attempt @F014-TS003', { timeout: 60_000 }, () =>
  withSendingApp(async ({ mac, messages, token }) => {
    // Given small send settings, and Messages failing the participant send.
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'sends'];

    // When a client queues a text to a new handle, and a chat with it appears before the retry.
    const request = await queueSend(token, NEW_HANDLE);
    await statusReaches(token, request.requestId, 'retry_wait', RETRY_MS);
    const chat = mac.messages.oneToOneChat(NEW_HANDLE, 'iMessage');
    messages.chats.push(chat);

    // Then the retry goes to that chat, opening no new conversation.
    const sent = await statusReaches(token, request.requestId, 'sent', RETRY_MS);
    expect(commands(messages.calls)).toEqual([OSASCRIPT, OSASCRIPT]);
    expect(sendArgs(messages)).toEqual([
      [request.text, NEW_HANDLE],
      [request.text, chat.guid],
    ]);
    expect(sent.attempts).toMatchObject([
      { n: 1, method: 'participant', result: 'error' },
      { n: 2, method: 'chat', result: 'sent' },
    ]);
  }),
);

test('a locked screen sends nothing and waits to retry as screen_locked @F014-TS004 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, Messages failing the participant send, and the screen locked.
    await useSendSettings(SMALL);
    messages.plan = ['fails'];
    messages.screenLocked = true;

    // When a client queues a text to a new handle.
    const request = await queueSend(token, NEW_HANDLE);

    // Then the new-conversation attempt opens nothing and presses nothing, and the request waits to retry as screen_locked.
    const locked = await waitForAttempts(token, request.requestId, 2);
    expect(locked).toMatchObject({ status: 'retry_wait', reason: 'screen_locked', attempts: [{ method: 'participant' }, { n: 2, method: 'ui', result: 'error' }] });
    expect(commands(messages.calls).slice(0, 2)).toEqual([OSASCRIPT, IOREG]);
    expect(openedUrls(messages.calls)).toEqual([]);
    expect(messages.written).toEqual([]);
  }),
);

test('a press-return refused for want of Accessibility fails as accessibility_denied @F014-TS005 @errorPath', { timeout: 60_000 }, () =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, Messages failing the participant send, and System Events refusing the keystroke.
    await useSendSettings(SMALL);
    messages.plan = ['fails', 'deniesAccessibility'];

    // When a client queues a text to a new handle.
    const request = await queueSend(token, NEW_HANDLE);

    // Then the new-conversation attempt fails, and the request waits to retry as accessibility_denied.
    const denied = await waitForAttempts(token, request.requestId, 2);
    expect(denied).toMatchObject({ status: 'retry_wait', reason: 'accessibility_denied', attempts: [{ method: 'participant' }, { n: 2, method: 'ui', result: 'error', error: 'osascript exit 1 (-1719)' }] });
  }),
);

test.each([
  {
    title: 'a new conversation Messages does not show as asked is never sent: no Return, unconfirmed as ui_unverified',
    // Its front window does not show the new conversation (another recipient, text or focus) when the script checks it.
    frontWindow: 'other' as const,
    press: [],
    reason: 'ui_unverified',
    error: 'osascript exit 1 (9001)',
    rows: 0,
  },
  {
    title: 'a new-conversation script that fails after its window check may have pressed Return: unconfirmed as messages_error',
    // Return is pressed (the text goes out), then osascript fails as System Events' reply times out.
    frontWindow: 'shownConversation' as const,
    press: ['sendsThenTimesOut' as const],
    reason: 'messages_error',
    error: 'osascript exit 1 (-1712)',
    rows: 1,
  },
])('$title, with no further attempt @errorPath', { timeout: 60_000 }, ({ frontWindow, press, reason, error, rows }) =>
  withSendingApp(async ({ messages, token }) => {
    // Given small send settings, Messages failing the participant send, and the new-conversation attempt as the case says.
    await useSendSettings(SMALL);
    messages.plan = ['fails', ...press];
    messages.frontWindow = frontWindow;

    // When a client queues a text to a new handle.
    const request = await queueSend(token, NEW_HANDLE);

    // Then the request ends unconfirmed for the case's reason (the conversation is left for the owner to check), with no
    // next attempt.
    const unconfirmed = await statusReaches(token, request.requestId, 'unconfirmed', RETRY_MS);
    expect(unconfirmed).toMatchObject({
      reason,
      nextAttemptAt: null,
      attempts: [{ n: 1, method: 'participant', result: 'error' }, { n: 2, method: 'ui', result: 'error', error }],
    });

    // And nothing more is tried, by ui or any method, so no text goes out twice.
    await delay(SMALL.backoffMaxSeconds * 1_000 + 500);
    expect(commands(messages.calls)).toEqual([OSASCRIPT, IOREG, OPEN, OSASCRIPT]);
    expect(messages.written).toHaveLength(rows);
    expect((await sendStatus(token, request.requestId)).attempts).toHaveLength(2);
  }),
);

/** The request once it is waiting to retry with this many attempts recorded. */
function waitForAttempts(token: string, requestId: string, attempts: number) {
  return vi.waitFor(
    async () => {
      const status = await sendStatus(token, requestId);
      if (status.status !== 'retry_wait' || status.attempts.length !== attempts) throw new Error(`the request is ${status.status} with ${status.attempts.length} attempts`);
      return status;
    },
    { timeout: RETRY_MS * attempts, interval: 100 },
  );
}
