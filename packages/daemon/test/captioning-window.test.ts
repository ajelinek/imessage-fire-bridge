// F008 TS002 and TS007: the Captioning window (the app's first window). Its main-side controller runs on stand-ins for
// Electron's window and ipcMain (captioning-support's captioningWindowStandIn), as main.ts wires the real ones: the
// Linked menu's "Attachment Captioning…" opens it (one at a time; choosing it again focuses it), main replays the saved
// choice to it once its page is ready, and its Save is checked in main (the sender and every field) before the choice
// is saved at once to captioning.json in the app's data folder (mode 0600), which a restart reads; closing it leaves the
// app syncing. An unusable custom command, or a choice the data folder cannot take, is refused with an error and
// saves nothing (TS007). The Mac is a fixture (sync-call-record's recorded setup); the cloud copy is read as an
// administrator.
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CAPTIONING_FILE, CaptioningSetting, MAX_CUSTOM_COMMAND_LENGTH, type CaptioningChoice } from '../src/captioning-setting.js';
import { CAPTIONING_CHANNELS } from '../src/captioning-window.js';
import { captioningWindowStandIn } from './captioning-support.js';
import { CAPTIONING_ITEM, chooseFromMenu, cloudCopySectionShown, SCHEDULE_ITEM, syncedWithinBudget, waitForMenuLines, waitForUpToDate } from './support.js';
import { stopAndStart, withRecordedLinkedApp } from './sync-call-record.js';

// The snapshot of the choice with nothing saved: Off, and no custom command.
const NOTHING_SAVED = { captioner: 'off', customCommand: '' };
const SAVED = { saved: true, message: 'Saved' };
// The window's status lines for a save that is refused (TS007): a command it cannot use, an unknown captioner, and a
// save main does not take (from another sender, or not written).
const NO_COMMAND = 'Enter a command for Custom.';
const NO_CAPTIONER = 'Choose a captioner.';
const NOT_SAVED = 'Couldn’t save. Close this window and try again.';
// The empty Mac's history load is done well within this long of linking.
const UP_TO_DATE_WAIT_MS = 30_000;
// The window's preload, which names the IPC channels itself (a sandboxed preload can require no module of the app's).
const PRELOAD = join(import.meta.dirname, '..', 'src', 'captioning-preload.cts');

test.each([
  { preset: 'Claude', captioner: 'claude' },
  { preset: 'Codex', captioner: 'codex' },
  { preset: 'OpenCode', captioner: 'opencode' },
] as const)(
  'the owner turns captioning on with $preset in the Captioning window, saved at once and kept across a restart @F008-TS002 @happyPath',
  { timeout: 60_000 },
  ({ captioner }) =>
    // Given the app is linked as the owner, with nothing saved for captioning.
    withRecordedLinkedApp(async ({ launched, keychain, options, mac, jane }) => {
      const { app } = launched;
      await waitForUpToDate(app, UP_TO_DATE_WAIT_MS);
      // Then the Linked menu's cloud-copy section ends with "Attachment Captioning…", after "Rebuild Schedule", and it
      // can be chosen.
      const section = cloudCopySectionShown(app).map(({ line, canBeChosen }) => ({ line, canBeChosen }));
      expect(section.slice(-2)).toEqual([
        { line: SCHEDULE_ITEM, canBeChosen: true },
        { line: CAPTIONING_ITEM, canBeChosen: true },
      ]);

      // When the owner chooses it.
      const stand = captioningWindowStandIn(() => app.captioning);
      await chooseFromMenu(app, CAPTIONING_ITEM, undefined, stand.controller);
      // Then the Captioning window opens with Off selected, once its page is ready.
      expect(stand.windows).toHaveLength(1);
      stand.windows[0]?.ready();
      expect(stand.windows[0]?.snapshots).toEqual([NOTHING_SAVED]);

      // When the owner chooses the preset and Save.
      // Then the window's status reads "Saved".
      expect(await stand.save({ captioner, customCommand: '' })).toEqual(SAVED);
      // And the choice is saved at once in captioning.json in the app's data folder, readable only by the owner.
      const file = join(options.messageSync.userDataDir, CAPTIONING_FILE);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ captioner });
      expect(statSync(file).mode & 0o777).toBe(0o600);

      // When the owner chooses "Attachment Captioning…" again.
      await chooseFromMenu(app, CAPTIONING_ITEM, undefined, stand.controller);
      // Then the open window is focused, and no other opens.
      expect([stand.windows.length, stand.windows[0]?.focused]).toEqual([1, 1]);

      // When the owner closes the window and chooses it again.
      stand.windows[0]?.close();
      await chooseFromMenu(app, CAPTIONING_ITEM, undefined, stand.controller);
      // Then a new window opens showing the saved choice.
      stand.windows[1]?.ready();
      expect(stand.windows[1]?.snapshots).toEqual([{ captioner, customCommand: '' }]);
      // And with its window closed, the app still syncs: Jane's next text reaches the cloud copy.
      stand.windows[1]?.close();
      const next = mac.messages.write(jane, { text: 'After closing the window' });
      await syncedWithinBudget('messages', next.guid, next.writtenAtMs);

      // When the app is restarted.
      await stopAndStart(
        { launched, keychain, options },
        {
          whilePaused: () => Promise.resolve(),
          resumed: async (_resumedAtMs, restarted) => {
            await waitForMenuLines(restarted.app, ['Linked']);
            // Then the Captioning window shows the saved choice.
            const again = captioningWindowStandIn(() => restarted.app.captioning);
            await vi.waitFor(() => chooseFromMenu(restarted.app, CAPTIONING_ITEM, undefined, again.controller));
            again.windows[0]?.ready();
            expect(again.windows[0]?.snapshots).toEqual([{ captioner, customCommand: '' }]);
          },
        },
      );
    }),
);

// TS007: the controller on a setting in a temp data folder of its own per test.
describe('the Captioning window on a setting in a temp data folder', () => {
  let userDataDir = '';
  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), 'daemon-captioning-'));
  });
  afterEach(() => rm(userDataDir, { recursive: true, force: true }));

  test.each([
    { command: 'empty', customCommand: '', message: NO_COMMAND },
    { command: 'only whitespace', customCommand: ' \t\n ', message: NO_COMMAND },
    { command: `over ${MAX_CUSTOM_COMMAND_LENGTH} characters`, customCommand: 'x'.repeat(MAX_CUSTOM_COMMAND_LENGTH + 1), message: 'The command is too long: at most 4,000 characters.' },
    { command: 'holding a NUL character', customCommand: 'caption\u0000 {file}', message: 'The command can’t contain a null character.' },
  ])('a custom command that is $command is refused with an error, and Save changes nothing @F008-TS007 @errorPath', async ({ customCommand, message }) => {
    // Given the owner saved Claude, and the Captioning window is open.
    const setting = new CaptioningSetting({ userDataDir });
    expect(setting.choose({ captioner: 'claude' })).toEqual({ saved: true });
    const file = join(userDataDir, CAPTIONING_FILE);
    const before = readFileSync(file, 'utf8');
    const stand = captioningWindowStandIn(() => setting);
    stand.controller.open();
    stand.windows[0]?.ready();

    // When the owner chooses Custom with the command and Save.
    const answer = await stand.save({ captioner: 'custom', customCommand });

    // Then the window's status shows the error for that command.
    expect(answer).toEqual({ saved: false, message });
    // And the file and the choice are unchanged.
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(setting.choice).toEqual({ captioner: 'claude' });
    expect(new CaptioningSetting({ userDataDir }).choice).toEqual({ captioner: 'claude' });
  });

  test.each([
    { input: 'from a sender other than the window', choice: { captioner: 'custom', customCommand: 'echo {file}' }, sender: {}, message: NOT_SAVED },
    { input: 'with a captioner the app does not know', choice: { captioner: 'shell', customCommand: 'echo {file}' }, message: NO_CAPTIONER },
    { input: 'that is not an object', choice: 'custom', message: NO_CAPTIONER },
    { input: 'with a command that is not a string', choice: { captioner: 'custom', customCommand: ['echo', '{file}'] }, message: NO_COMMAND },
  ] as { input: string; choice: unknown; sender?: object; message: string }[])('a save $input is refused in main, and Save changes nothing @F008-TS007 @errorPath', async ({ choice, sender, message }) => {
    // Given nothing is saved, and the Captioning window is open.
    const setting = new CaptioningSetting({ userDataDir });
    const stand = captioningWindowStandIn(() => setting);
    stand.controller.open();

    // When the save arrives.
    const answer = await stand.save(choice, sender);

    // Then it is refused with its status line, and nothing is saved.
    expect(answer).toEqual({ saved: false, message });
    expect(setting.choice).toEqual({ captioner: 'off' });
    expect(new CaptioningSetting({ userDataDir }).choice).toEqual({ captioner: 'off' });
  });

  test('a choice that cannot be written is refused with an error, and the saved choice stays @F008-TS007 @errorPath', async () => {
    // Given the owner saved Claude, the Captioning window is open, and the app's data folder can no longer be written.
    const setting = new CaptioningSetting({ userDataDir });
    expect(setting.choose({ captioner: 'claude' })).toEqual({ saved: true });
    const stand = captioningWindowStandIn(() => setting);
    stand.controller.open();
    stand.windows[0]?.ready();
    chmodSync(userDataDir, 0o500);
    try {
      // When the owner chooses Codex and Save.
      const answer = await stand.save({ captioner: 'codex' });

      // Then the window's status shows an error, not "Saved", and the choice is still Claude.
      expect(answer).toEqual({ saved: false, message: NOT_SAVED });
      expect(setting.choice).toEqual({ captioner: 'claude' });
    } finally {
      chmodSync(userDataDir, 0o700);
    }
    // And the file still holds Claude.
    expect(new CaptioningSetting({ userDataDir }).choice).toEqual({ captioner: 'claude' });
  });

  test('a missing, unreadable or invalid captioning file reads as Off @F008-TS007 @edgePath', () => {
    // Given captioning.json holds no valid choice (none, then not JSON, then a custom choice with no command).
    const read = (contents: string | undefined): CaptioningChoice => {
      if (contents !== undefined) writeFileSync(join(userDataDir, CAPTIONING_FILE), contents);
      return new CaptioningSetting({ userDataDir }).choice;
    };
    // Then each reads as Off.
    expect([read(undefined), read('{not json'), read(JSON.stringify({ captioner: 'custom' }))]).toEqual([{ captioner: 'off' }, { captioner: 'off' }, { captioner: 'off' }]);
  });
});

test('the preload sends on the channels main handles @F008-TS002 @edgePath', () => {
  // Given the window's preload source; then it names both of the controller's channels.
  const preload = readFileSync(PRELOAD, 'utf8');
  expect(Object.values(CAPTIONING_CHANNELS).filter((channel) => !preload.includes(`'${channel}'`))).toEqual([]);
});
