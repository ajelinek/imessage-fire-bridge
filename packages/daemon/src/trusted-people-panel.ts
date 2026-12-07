// The tray popover's Trusted People panel, main side: the owner manages the people whose texts may ask an agent to act.
// Input is shape-checked here, never trusted; the bridge validates the rest, and a refusal's line never quotes the input.
// Nothing here logs, so no name, phone number or email reaches a log.
import type { TrustedPeople } from '../../function/src/trusted-people.js';
import type { TrustedPersonInput } from '../../function/src/router.js';
import { BridgeListFeed, isRecord, isString, LOAD_FAILED, type BridgeListCore, type BridgeListSnapshot } from './bridge-list-feed.js';
import type { BridgeCallOptions } from './link.js';
import type { IntentAnswer } from './pending-sends-panel.js';
import type { PopoverPanel } from './popover-window.js';
import { bridgeTrpc } from './trpc.js';

/** Named again in popover-preload.cts's PANELS table. */
export const TRUSTED_PEOPLE_CHANNELS = {
  snapshot: 'trusted-people:snapshot',
  add: 'trusted-people:add',
  update: 'trusted-people:update',
  remove: 'trusted-people:remove',
  refresh: 'trusted-people:refresh',
} as const;
export type TrustedPeopleSnapshot = BridgeListSnapshot<TrustedPeople>;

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

// Only this Mac app writes the list, so it is not refetched on outbox changes.
export function trustedPeoplePanel(core: BridgeListCore): PopoverPanel {
  const feed = new BridgeListFeed(core, (options) => bridgeTrpc(options).trusted.list.query(), LOAD_FAILED, { refetchOnOutboxChange: false });
  // Any answer means the change was made (a refusal arrives as an error); the feed refetches either way.
  const change = (call: (options: BridgeCallOptions) => Promise<unknown>, done: IntentAnswer) =>
    feed.change({ call, answer: () => done, failed: (message): IntentAnswer => ({ ok: false, message }), refusals: REFUSALS });
  return feed.panel(TRUSTED_PEOPLE_CHANNELS, {
    [TRUSTED_PEOPLE_CHANNELS.add]: (input) => {
      const person = personInput(input);
      return person === undefined ? NOT_SENT : change((options) => bridgeTrpc(options).trusted.add.mutate(person), ADDED);
    },
    [TRUSTED_PEOPLE_CHANNELS.update]: (input) => {
      const [id, person] = [idOf(input), personInput(input)];
      return id === undefined || person === undefined ? NOT_SENT : change((options) => bridgeTrpc(options).trusted.update.mutate({ id, ...person }), SAVED);
    },
    [TRUSTED_PEOPLE_CHANNELS.remove]: (input) => {
      const id = idOf(input);
      return id === undefined ? NOT_SENT : change((options) => bridgeTrpc(options).trusted.remove.mutate({ id }), REMOVED);
    },
  });
}

// Blank contacts are left out; undefined for a bad shape or with neither a phone number nor an email.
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
