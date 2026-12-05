// The tray popover's Trusted People panel, main side (F018): the owner adds, edits and removes the people agents may
// auto-respond to and act for. Its snapshot is the bridge's own list (trusted.list, through the core's bridge calls),
// refetched as every bridge panel's is (bridge-panel.ts); only this Mac app writes the list, so nothing else changes it.
// The page's add, update and remove are checked here (their shape: a full name, a phone number and an email as strings,
// blank ones left out, and an update's or remove's id), never trusted, and answered with "Added", "Saved" or "Removed", or
// why not: a fixed line for the bridge's refusal, which never quotes the input. The bridge normalizes and validates the
// rest. Nothing here logs, so no name, phone number or email reaches a log.
import type { TrustedPeople } from '../../function/src/trusted-people.js';
import type { TrustedPersonInput } from '../../function/src/router.js';
import { BridgePanel, isRecord, isString, type BridgePanelCore, type BridgePanelSnapshot, type IntentAnswer } from './bridge-panel.js';
import type { PopoverPanel } from './popover-window.js';
import { addTrustedPerson, listTrustedPeople, removeTrustedPerson, updateTrustedPerson } from './trpc.js';

/** The panel's IPC channels: its snapshot, and its intents (named again in popover-preload.cts's PANELS table). */
export const TRUSTED_PEOPLE_CHANNELS = {
  snapshot: 'trusted-people:snapshot',
  add: 'trusted-people:add',
  update: 'trusted-people:update',
  remove: 'trusted-people:remove',
  refresh: 'trusted-people:refresh',
} as const;
/** What the panel shows: not linked, the first list loading, a list that couldn't be fetched, or the bridge's list. */
export type TrustedPeopleSnapshot = BridgePanelSnapshot<TrustedPeople>;

const CHECK_INPUT = 'Enter a full name and at least one valid phone number or email.';
const NOT_SENT: IntentAnswer = { ok: false, message: CHECK_INPUT };
const ADDED: IntentAnswer = { ok: true, message: 'Added' };
const SAVED: IntentAnswer = { ok: true, message: 'Saved' };
const REMOVED: IntentAnswer = { ok: true, message: 'Removed' };
// The page's line for a call the bridge refused, by its HTTP status.
const REFUSALS: Readonly<Record<number, string>> = {
  400: CHECK_INPUT,
  404: 'This person is no longer on the list.',
  409: 'That phone number or email is already on the list.',
  412: 'The list is full. Remove someone first.',
};

/** The Trusted People panel on this core, for the popover's controller (popover-window.ts). */
export function trustedPeoplePanel(core: BridgePanelCore): PopoverPanel {
  const panel = new BridgePanel(core, { fetch: (options) => listTrustedPeople(options), refusals: REFUSALS });
  // Every answer the bridge gives a change is that change done (a refusal is an error).
  const changed = (done: IntentAnswer) => () => done;
  return panel.popoverPanel(TRUSTED_PEOPLE_CHANNELS, {
    [TRUSTED_PEOPLE_CHANNELS.add]: (input) => {
      const person = personInput(input);
      return person === undefined ? NOT_SENT : panel.change((options) => addTrustedPerson(options, person), changed(ADDED));
    },
    [TRUSTED_PEOPLE_CHANNELS.update]: (input) => {
      const [id, person] = [idOf(input), personInput(input)];
      return id === undefined || person === undefined ? NOT_SENT : panel.change((options) => updateTrustedPerson(options, { id, ...person }), changed(SAVED));
    },
    [TRUSTED_PEOPLE_CHANNELS.remove]: (input) => {
      const id = idOf(input);
      return id === undefined ? NOT_SENT : panel.change((options) => removeTrustedPerson(options, id), changed(REMOVED));
    },
  });
}

// The page's person as the bridge takes it, a blank phone number or email left out; undefined when its shape is not a
// person's (a name, and a phone number and email each a string when given) or it has neither a phone number nor an email.
function personInput(input: unknown): TrustedPersonInput | undefined {
  if (!isRecord(input) || !isString(input['fullName'])) return undefined;
  const contacts = (['phone', 'email'] as const).map((field) => [field, input[field]] as const);
  if (!contacts.every(([, value]) => value === undefined || isString(value))) return undefined;
  const given = contacts.filter((contact): contact is readonly ['phone' | 'email', string] => isString(contact[1]) && contact[1].trim() !== '');
  return given.length === 0 ? undefined : { fullName: input['fullName'], ...Object.fromEntries(given) };
}

function idOf(input: unknown): string | undefined {
  return isRecord(input) && isString(input['id']) ? input['id'] : undefined;
}
