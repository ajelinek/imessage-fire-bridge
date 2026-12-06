// The tray popover's Settings panel, main side (F025): the owner reads and changes the bridge's settings (the retry limit,
// the SMS switch, the retry waits, the default phone region and keep-awake). Its snapshot is the bridge's own settings
// (settings.get, through the core's bridge calls), with the supported phone regions (api-contract.ts's PHONE_REGIONS,
// the one list), fetched on becoming linked, when the popover opens, on the page's Try Again and after every save, but
// not on changes to the open send requests (bridge-list-feed.ts, shared with the other panels). Each loaded snapshot turns keep-awake on or off
// as the bridge's setting says, so it follows the bridge from link time whether or not the popover ever opens. The page's
// save is checked here (a record of only the six settings, numbers for the four numeric ones, a string region, a
// boolean keep-awake, at least one), never trusted, sent with only the fields given, and answered "Saved" or with the
// bridge's reasons, the first as its line, or a fixed line. Nothing here logs, so no setting's value reaches a log.
import { PHONE_REGIONS } from '../../function/src/api-contract.js';
import type { SettingsPatchInput } from '../../function/src/router.js';
import type { OwnerSettings, SettingsAnswer, SettingsProblem } from '../../function/src/settings.js';
import type { KeepAwake } from './keep-awake.js';
import type { BridgeCallOptions } from './link.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const SETTINGS_CHANNELS = {
  snapshot: 'settings:snapshot',
  save: 'settings:save',
  refresh: 'settings:refresh',
} as const;
/** A supported phone region, as the page lists it (it names each region itself). */
export type RegionOption = { code: string; callingCode: string };
/** What the panel shows: not linked, the settings loading, settings that couldn't be fetched, or the bridge's settings. */
export type SettingsSnapshot = BridgeListSnapshot<{ settings: OwnerSettings; regions: RegionOption[] }>;
/** The answer to a save: saved, or why not, with the bridge's problem for each refused setting (none for any other failure). */
export type SaveAnswer = { ok: true; message: string } | { ok: false; message: string; problems: SettingsProblem[] };

const REGIONS: readonly RegionOption[] = PHONE_REGIONS.map(({ code, callingCode }) => ({ code, callingCode }));
const SAVED: SaveAnswer = { ok: true, message: 'Saved' };
const CHECK_INPUT = 'Check the settings, then try again.';
const notSaved = (message: string): SaveAnswer => ({ ok: false, message, problems: [] });
// The page's line for a call the bridge refused, by its HTTP status.
const REFUSALS: Readonly<Record<number, string>> = { 400: CHECK_INPUT };
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
// The settings a save may name, each with the type it must have (the bridge checks the rest).
const SETTING_TYPES: Readonly<Record<keyof OwnerSettings, (value: unknown) => boolean>> = {
  maxAttempts: isNumber,
  imessageAttemptsBeforeSms: isNumber,
  backoffBaseSeconds: isNumber,
  backoffMaxSeconds: isNumber,
  defaultPhoneRegion: isString,
  keepAwakeWhileSending: (value) => typeof value === 'boolean',
};

/** The Settings panel on this core, turning this keep-awake on or off, for the popover's controller (popover-window.ts). */
export function settingsPanel(core: BridgeListCore, keepAwake: Pick<KeepAwake, 'setEnabled'>): PopoverPanel {
  // Each fetch turns keep-awake on or off as the bridge's setting says (keep-awake holds nothing outside Linked).
  const fetchSettings = async (options: BridgeCallOptions) => {
    const settings = await bridgeTrpc(options).settings.get.query();
    keepAwake.setEnabled(settings.keepAwakeWhileSending);
    return { settings, regions: [...REGIONS] };
  };
  const feed = new BridgeListFeed(core, fetchSettings, LOAD_FAILED, { refetchOnOutboxChange: false });
  return feed.panel(SETTINGS_CHANNELS, {
    [SETTINGS_CHANNELS.save]: (input) => {
      const patch = patchOf(input);
      if (patch === undefined) return notSaved(CHECK_INPUT);
      return feed.change({ call: (options) => bridgeTrpc(options).settings.update.mutate(patch), answer: answerOf, failed: notSaved, refusals: REFUSALS });
    },
  });
}

// The bridge's answer as the page's: saved, or its first problem's message with every problem.
function answerOf(answer: SettingsAnswer): SaveAnswer {
  if (answer.changed) return SAVED;
  return { ok: false, message: answer.problems[0]?.message ?? CHECK_INPUT, problems: answer.problems };
}

// The page's save as the bridge takes it; undefined when its shape is not a change of the settings.
function patchOf(input: unknown): SettingsPatchInput | undefined {
  if (!isRecord(input) || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  const typed = entries.every(([field, value]) => Object.hasOwn(SETTING_TYPES, field) && SETTING_TYPES[field as keyof OwnerSettings](value));
  return entries.length > 0 && typed ? (Object.fromEntries(entries) as SettingsPatchInput) : undefined;
}
