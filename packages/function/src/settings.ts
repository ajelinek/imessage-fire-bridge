// The owner's settings (F025; D03 system/settings data): the retry limit, the SMS switch, the retry waits, the default
// phone region and keep-awake. The one home of their defaults (D01) and rules: settings.get reads them (each stored value
// that keeps its own rule, else its default), settings.update checks the stored settings with the change merged in and
// stores only the changed fields, or refuses with every problem, a fixed message per setting in the owner's words that
// quotes nothing of the input. The outbox (outbox-store.ts, pending-sends.ts) and the person lookups (message-reads.ts,
// message-search.ts) read them through ownerSettingsOf. system/settings' other fields (ownerTimezone, syncEpoch, a
// claim lease, F019's send pause, which send-pause.ts owns) are kept. Nothing here logs.
import { FieldValue, type DocumentSnapshot } from 'firebase-admin/firestore';
import { isPhoneRegion, type PhoneRegion } from './api-contract.js';
import { db } from './firebase.js';
import { settingsDocument } from './message-store.js';
import type { SettingsPatchInput } from './router.js';

export type OwnerSettings = {
  maxAttempts: number;
  imessageAttemptsBeforeSms: number;
  backoffBaseSeconds: number;
  backoffMaxSeconds: number;
  defaultPhoneRegion: PhoneRegion;
  keepAwakeWhileSending: boolean;
};
/** Why a setting was refused: the setting, and the line the owner is shown. */
export type SettingsProblem = { field: keyof OwnerSettings; message: string };
/** What settings.update answers: the settings now, or every problem (nothing stored). */
export type SettingsAnswer = { changed: true; settings: OwnerSettings } | { changed: false; problems: SettingsProblem[] };

/** The settings when none are stored (D01): 15 attempts, SMS after 5, 30 s doubling to 1 h, the US, keep-awake off. */
export const DEFAULT_OWNER_SETTINGS: Readonly<OwnerSettings> = {
  maxAttempts: 15,
  imessageAttemptsBeforeSms: 5,
  backoffBaseSeconds: 30,
  backoffMaxSeconds: 3_600,
  defaultPhoneRegion: 'US',
  keepAwakeWhileSending: false,
};

type Field = keyof OwnerSettings;
const FIELDS = Object.keys(DEFAULT_OWNER_SETTINGS) as Field[];
// The most attempts, the longest first wait and the longest wait, in seconds (one day).
const MAX_ATTEMPTS = 50;
const MAX_FIRST_WAIT = 3_600;
const MAX_WAIT = 86_400;
const wholeIn = (min: number, max: number) => (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
// Each setting's own rule, alone.
const OWN_RULES: Readonly<Record<Field, (value: unknown) => boolean>> = {
  maxAttempts: wholeIn(1, MAX_ATTEMPTS),
  imessageAttemptsBeforeSms: wholeIn(1, MAX_ATTEMPTS),
  backoffBaseSeconds: wholeIn(1, MAX_FIRST_WAIT),
  backoffMaxSeconds: wholeIn(1, MAX_WAIT),
  defaultPhoneRegion: isPhoneRegion,
  keepAwakeWhileSending: (value) => typeof value === 'boolean',
};
// The rules between two settings: the lower may not exceed the upper; a break is the checked setting's problem.
type Pair = { lower: Field; upper: Field; checked: Field };
const PAIRS: readonly Pair[] = [
  { lower: 'imessageAttemptsBeforeSms', upper: 'maxAttempts', checked: 'imessageAttemptsBeforeSms' },
  { lower: 'backoffBaseSeconds', upper: 'backoffMaxSeconds', checked: 'backoffMaxSeconds' },
];
// Each setting's refusal, naming it as the owner sees it and what it may be.
const MESSAGES: Readonly<Record<Field, string>> = {
  maxAttempts: `The retry limit must be a whole number from 1 to ${MAX_ATTEMPTS}.`,
  imessageAttemptsBeforeSms: 'Switch to SMS after must be a whole number from 1 up to the retry limit.',
  backoffBaseSeconds: `The first retry wait must be a whole number of seconds from 1 to ${MAX_FIRST_WAIT}.`,
  backoffMaxSeconds: `The longest retry wait must be a whole number of seconds, at least the first retry wait and at most ${MAX_WAIT}.`,
  defaultPhoneRegion: 'Choose a supported phone region.',
  keepAwakeWhileSending: 'Keep awake must be on or off.',
};

/**
 * The owner's settings as system/settings stores them: each stored value that keeps its own rule, else its default. A
 * pair that breaks its rule between them (never stored by an update) reads its lower setting as the upper one, which
 * sends and waits as the stored pair did.
 */
export function ownerSettingsOf(settings: DocumentSnapshot | undefined): OwnerSettings {
  const read = (field: Field): [Field, unknown] => {
    const value: unknown = settings?.get(`data.${field}`);
    return [field, OWN_RULES[field](value) ? value : DEFAULT_OWNER_SETTINGS[field]];
  };
  const stored = Object.fromEntries(FIELDS.map(read)) as OwnerSettings;
  for (const { lower, upper } of PAIRS) if ((stored[lower] as number) > (stored[upper] as number)) Object.assign(stored, { [lower]: stored[upper] });
  return stored;
}

/** Every problem with these settings, in the settings' order: each value against its own rule, then each pair's. */
export function settingsProblems(settings: Readonly<Record<Field, unknown>>): SettingsProblem[] {
  const invalid = new Set(FIELDS.filter((field) => !OWN_RULES[field](settings[field])));
  const crossed = PAIRS.filter(({ lower, upper }) => !invalid.has(lower) && !invalid.has(upper) && (settings[lower] as number) > (settings[upper] as number));
  for (const { checked } of crossed) invalid.add(checked);
  return FIELDS.filter((field) => invalid.has(field)).map((field) => ({ field, message: MESSAGES[field] }));
}

/** The owner's settings now. */
export async function getOwnerSettings(): Promise<OwnerSettings> {
  return ownerSettingsOf(await settingsDocument().get());
}

/**
 * Changes the settings this patch names, in one transaction: the stored settings with the patch merged in are checked
 * whole (so a lower retry limit is refused for an SMS switch above it); any problem refuses every change, else only the
 * patched fields are stored, every other field of system/settings kept.
 */
export function updateOwnerSettings(patch: SettingsPatchInput): Promise<SettingsAnswer> {
  const changes = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  return db.runTransaction(async (transaction) => {
    const merged = { ...ownerSettingsOf(await transaction.get(settingsDocument())), ...changes };
    const problems = settingsProblems(merged);
    if (problems.length > 0) return { changed: false, problems };
    transaction.set(settingsDocument(), { data: changes, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { changed: true, settings: merged as OwnerSettings };
  });
}
