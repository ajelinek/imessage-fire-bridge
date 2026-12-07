// The tray popover's Settings panel, main side: the owner reads and changes the bridge's settings. Every fetch applies
// keep-awake, so it follows the bridge from link time even if the popover never opens. A save is type-checked here,
// never trusted, and sent with only the fields given. Nothing here logs, so no setting's value reaches a log.
import { PHONE_REGIONS } from '../../function/src/api-contract.js';
import type { SettingsPatchInput } from '../../function/src/router.js';
import type { OwnerSettings, SettingsAnswer, SettingsProblem } from '../../function/src/settings.js';
import type { KeepAwake } from './keep-awake.js';
import type { BridgeCallOptions } from './link.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** Named again in popover-preload.cts's PANELS table. */
export const SETTINGS_CHANNELS = {
  snapshot: 'settings:snapshot',
  save: 'settings:save',
  refresh: 'settings:refresh',
} as const;
/** The page supplies each region's display name itself. */
export type RegionOption = { code: string; callingCode: string };
export type SettingsSnapshot = BridgeListSnapshot<{ settings: OwnerSettings; regions: RegionOption[] }>;
/** problems lists the bridge's reason for each refused setting; empty for any other failure. */
export type SaveAnswer = { ok: true; message: string } | { ok: false; message: string; problems: SettingsProblem[] };

const REGIONS: readonly RegionOption[] = PHONE_REGIONS.map(({ code, callingCode }) => ({ code, callingCode }));
const SAVED: SaveAnswer = { ok: true, message: 'Saved' };
const CHECK_INPUT = 'Check the settings, then try again.';
const notSaved = (message: string): SaveAnswer => ({ ok: false, message, problems: [] });
// The page's line for a call the bridge refused, by its HTTP status.
const REFUSALS: Readonly<Record<number, string>> = { 400: CHECK_INPUT };
const isNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
// Only the type is checked here; the bridge validates the values.
const SETTING_TYPES: Readonly<Record<keyof OwnerSettings, (value: unknown) => boolean>> = {
  maxAttempts: isNumber,
  imessageAttemptsBeforeSms: isNumber,
  backoffBaseSeconds: isNumber,
  backoffMaxSeconds: isNumber,
  defaultPhoneRegion: isString,
  keepAwakeWhileSending: (value) => typeof value === 'boolean',
};

export function settingsPanel(core: BridgeListCore, keepAwake: Pick<KeepAwake, 'setEnabled'>): PopoverPanel {
  // Each fetch applies the bridge's keep-awake setting (keep-awake holds nothing outside Linked).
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

// A refusal shows its first problem's message as the line.
function answerOf(answer: SettingsAnswer): SaveAnswer {
  if (answer.changed) return SAVED;
  return { ok: false, message: answer.problems[0]?.message ?? CHECK_INPUT, problems: answer.problems };
}

// Undefined unless it names at least one known setting, each of the right type, and nothing else.
function patchOf(input: unknown): SettingsPatchInput | undefined {
  if (!isRecord(input) || Array.isArray(input)) return undefined;
  const entries = Object.entries(input);
  const typed = entries.every(([field, value]) => Object.hasOwn(SETTING_TYPES, field) && SETTING_TYPES[field as keyof OwnerSettings](value));
  return entries.length > 0 && typed ? (Object.fromEntries(entries) as SettingsPatchInput) : undefined;
}
