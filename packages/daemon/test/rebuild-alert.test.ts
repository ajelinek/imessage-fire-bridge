// F007 TSM002 round 2: the rebuild alert's dismissals. The owner chooses "Rebuild Cloud Copy…" and then Cancel, or closes
// the alert (support's alert stand-in answering with its cancel button, as macOS does on Escape), or a click that would
// open a second alert while the rebuild alert or Claude Code's revoke alert (F004) is open is ignored, as the app's one
// alert at a time has it; nothing is deleted and no rebuild starts (TS011). The Mac holds "a small history of 500 texts"
// (small-history.ts), loaded before the scenario (history-support's historyLoaded), with Claude Code connected before
// the app links; the cloud copy then holds "a forged message" and the bridge "the bridge's other records"
// (history-support). The app's sync calls are read from the stand-in's record of each (sync-call-record), its revoke
// calls from the bridge stand-in's called paths, and the menu's cloud-copy lines are recorded at each change the core
// publishes.
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { ownerIdToken, registerClient } from '../../function/test/support.js';
import type { BridgeApp } from '../src/app.js';
import { expectOtherRecordsUnchanged, historyLoaded, writeForgedMessage, writeOtherRecords } from './history-support.js';
import { linkedWithSmallHistory } from './small-history.js';
import {
  chooseFromMenu,
  CLAUDE_CODE_ROW,
  cloudCopy,
  cloudCopyLineShown,
  expectStillWorks,
  LIST_WAIT_MS,
  REBUILD_ITEM,
  rebuildCanBeChosen,
  recordCloudCopyLines,
  REVOKE_PATH,
  signIn,
  THIS_MAC_ROW,
  UP_TO_DATE,
  waitForAppRows,
  type AlertStandIn,
} from './support.js';
import { isWipeCall } from './sync-call-record.js';

const SMALL_HISTORY_TEXTS = 500;
// The dismissal is checked this long after it.
const QUIET_MS = 10_000;
// Linking, the history load, the 10 quiet seconds and the checks after, with room to spare.
const TEST_TIMEOUT_MS = 120_000;
const REBUILD_MESSAGE = 'Rebuild the cloud copy?';
const REVOKE_CLAUDE_CODE_MESSAGE = 'Revoke “Claude Code”?';
// A cloud-copy line that says a rebuild runs or is unfinished.
const REBUILD_LINE = /^(Rebuilding:|Rebuild unfinished)/;

/** A menu choice the owner makes: "Rebuild Cloud Copy…", or "Revoke…" in Claude Code's submenu; resolves once the app has acted on it. */
type MenuChoice = (app: BridgeApp) => Promise<void>;
/**
 * One of TS011's Examples: the menu choice that opens the alert, the one made while it is open (if any), how the owner
 * answers the open alert, and the message of the one alert shown.
 */
type Dismissal = { dismissal: string; opens: MenuChoice; whileOpen?: MenuChoice; answer(alerts: AlertStandIn): void; message: string };

const chooseRebuild: MenuChoice = (app) => chooseFromMenu(app, REBUILD_ITEM);
const chooseRevokeClaudeCode: MenuChoice = (app) => chooseFromMenu(app, CLAUDE_CODE_ROW, 'Revoke…');
const cancel = (alerts: AlertStandIn): void => alerts.choose('Cancel');

const DISMISSALS: Dismissal[] = [
  { dismissal: 'the owner cancels the rebuild alert', opens: chooseRebuild, answer: cancel, message: REBUILD_MESSAGE },
  { dismissal: 'the owner closes the rebuild alert', opens: chooseRebuild, answer: (alerts) => alerts.close(), message: REBUILD_MESSAGE },
  {
    dismissal: 'the owner chooses Rebuild while the revoke alert is open, then cancels it',
    opens: chooseRevokeClaudeCode,
    whileOpen: chooseRebuild,
    answer: cancel,
    message: REVOKE_CLAUDE_CODE_MESSAGE,
  },
  {
    dismissal: 'the owner chooses Revoke… while the rebuild alert is open, then cancels it',
    opens: chooseRebuild,
    whileOpen: chooseRevokeClaudeCode,
    answer: cancel,
    message: REBUILD_MESSAGE,
  },
];

test.each(DISMISSALS)('when $dismissal, nothing is deleted and no rebuild starts @TS011 @errorPath', { timeout: TEST_TIMEOUT_MS }, (example) =>
  // Given the bridge is running on the emulator suite behind its public address.
  // And Claude Code is connected.
  // And the Mac's Messages database holds a small history of 500 texts.
  // And the app is linked as the owner, and its history load has finished.
  linkedWithSmallHistory(
    { texts: SMALL_HISTORY_TEXTS },
    async (linked, { claudeCode }) => {
      const { launched, syncCalls, bridge, alerts, jane } = linked;
      const { app } = launched;
      await historyLoaded(linked);
      await waitForAppRows(app, [CLAUDE_CODE_ROW, THIS_MAC_ROW], LIST_WAIT_MS);
      // And the cloud copy holds a forged message.
      const forged = await writeForgedMessage(jane);
      // And the test records every field of every message and chat in the cloud copy.
      const recorded = await Promise.all([cloudCopy('messages'), cloudCopy('chats')]);
      expect(recorded[0].has(forged)).toBe(true);
      // And the bridge holds the bridge's other records.
      const others = await writeOtherRecords();
      const lines = recordCloudCopyLines(app);
      const callsFrom = syncCalls.calls.length;

      // When <dismissal>.
      await dismiss(app, alerts, example);
      // Then <alerts shown>: exactly one alert was shown, with this message (and the app made no revoke call).
      expect(alerts.shown.map(({ message }) => message)).toEqual([example.message]);
      expect(bridge.calledPaths).not.toContain(REVOKE_PATH);
      // And 10 seconds later the app has made no wipe call, and the menu shows "Cloud copy up to date" and no
      // "Rebuilding:" or "Rebuild unfinished" line.
      await delay(QUIET_MS);
      expect(syncCalls.calls.slice(callsFrom).filter(isWipeCall)).toEqual([]);
      expect(cloudCopyLineShown(app)).toBe(UP_TO_DATE);
      expect(lines.filter((line) => REBUILD_LINE.test(line ?? ''))).toEqual([]);
      // And "Rebuild Cloud Copy…" can be chosen.
      expect(rebuildCanBeChosen(app)).toBe(true);
      // And the cloud copy holds every message and chat as recorded, field for field, the forged message included.
      expect(await Promise.all([cloudCopy('messages'), cloudCopy('chats')])).toEqual(recorded);
      // And the bridge's other records are each unchanged, field for field.
      await expectOtherRecordsUnchanged(others);
      // And Claude Code's next tool call confirms the caller is the owner.
      await expectStillWorks(claudeCode.clientId, claudeCode.refreshToken);
    },
    // (Claude Code signs in before the app links, so the app's first fetch of its connected apps lists it.)
    async () => {
      const clientId = await registerClient('Claude Code');
      const { refresh_token: refreshToken } = await signIn(clientId, await ownerIdToken());
      return { claudeCode: { clientId, refreshToken } };
    },
  ),
);

/**
 * The owner's dismissal: the first menu choice opens its alert; the choice made while it is open shows no second alert;
 * then the owner answers the open alert. Resolves once the app has acted on both choices.
 */
async function dismiss(app: BridgeApp, alerts: AlertStandIn, { opens, whileOpen, answer }: Dismissal): Promise<void> {
  const opening = opens(app);
  await vi.waitFor(() => expect(alerts.shown).toHaveLength(1));
  // (A click shows its alert at once, so a second alert would already be recorded here.)
  const ignored = whileOpen?.(app);
  expect(alerts.shown).toHaveLength(1);
  answer(alerts);
  await Promise.all([opening, ignored]);
}
