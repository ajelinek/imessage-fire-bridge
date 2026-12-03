// F010 @TS007: search is isolated in message-search.ts, and only the Functions emulator gets the emulator-only engine
// (the emulator cannot run Pipeline search()). The production pipeline is built, never run: these need no emulator.
import { expect, test } from 'vitest';
import { emulatorEngine, messagesPipeline, pipelineEngine, searchEngine } from '../src/message-search.js';

// A built pipeline's stages as Firestore's wire format has them (the SDK's internal serialization).
type StageProto = { name: string; args?: unknown[] };
const stagesOf = (pipeline: unknown) => (pipeline as { _toProto(): { stages: StageProto[] } })._toProto().stages;

test.each([
  { env: {}, engine: 'pipeline' },
  { env: { FUNCTIONS_EMULATOR: 'false' }, engine: 'pipeline' },
  { env: { FUNCTIONS_EMULATOR: '1' }, engine: 'pipeline' },
  { env: { FUNCTIONS_EMULATOR: 'true' }, engine: 'emulator' },
])('with FUNCTIONS_EMULATOR $env.FUNCTIONS_EMULATOR search runs on the $engine engine @TS007', ({ env, engine }) => {
  expect(searchEngine(env)).toBe(engine === 'emulator' ? emulatorEngine : pipelineEngine);
});

test('the production message search keeps out one-time codes after the search stage, then sorts newest first and caps the results @TS007', () => {
  // When the production pipeline for a search is built.
  const stages = stagesOf(messagesPipeline({ query: 'dinner friday', limit: 5 }));

  // Then it searches the messages, filters out one-time codes in a later stage, sorts newest first after the filters,
  // and ends with the cap.
  const names = stages.map(({ name }) => name);
  expect(names.slice(0, 2)).toEqual(['collection', 'search']);
  const filters = stages.filter(({ name }) => name === 'where').map((stage) => JSON.stringify(stage.args));
  expect(filters.some((filter) => filter.includes('"fieldReferenceValue":"isOtp"') && filter.includes('"booleanValue":false'))).toBe(true);
  expect(names.slice(-2)).toEqual(['sort', 'limit']);
  expect(names.lastIndexOf('where')).toBeLessThan(names.indexOf('sort'));
  const sort = JSON.stringify(stages.at(-2)?.args);
  expect(sort.includes('"fieldReferenceValue":"sentAt"') && sort.includes('"descending"')).toBe(true);
});
