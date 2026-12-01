// F005 decoder unit tests (round-1 advisory), with no emulator: decodeAttributedBody reads the reference blobs' texts,
// falls back to the length prefix after "NSString" when the 0x01 0x2B marker is missing, and gives null, never
// throwing, for the iphone plugin's malformed and tiny non-text reference blobs (@TS008).
import { expect, test } from 'vitest';
import { decodeAttributedBody } from '../src/attributed-body.js';
import { MALFORMED_BLOB, MEDIUM_BLOB, MEDIUM_TEXT, SHORT_BLOB, SHORT_TEXT, TINY_BLOB } from './attributed-body-fixtures.js';

// The medium blob with its 0x01 0x2B marker zeroed: only the fallback past "NSString" can find its string run.
const MARKER = Buffer.from([0x01, 0x2b]);
const WITHOUT_MARKER = Buffer.from(MEDIUM_BLOB);
WITHOUT_MARKER.fill(0, MEDIUM_BLOB.indexOf(MARKER), MEDIUM_BLOB.indexOf(MARKER) + MARKER.length);

test.each([
  { blob: 'the short reference blob', bytes: SHORT_BLOB, expected: SHORT_TEXT },
  { blob: 'the medium reference blob', bytes: MEDIUM_BLOB, expected: MEDIUM_TEXT },
])('$blob decodes to its text @TS002', ({ bytes, expected }) => {
  expect(decodeAttributedBody(bytes)).toBe(expected);
});

test('a blob with no 0x01 0x2B marker decodes through the fallback past "NSString" @TS002', () => {
  expect(WITHOUT_MARKER.includes(MARKER)).toBe(false);
  expect(decodeAttributedBody(WITHOUT_MARKER)).toBe(MEDIUM_TEXT);
});

test.each([
  { blob: 'the malformed reference blob', bytes: MALFORMED_BLOB },
  { blob: 'the tiny non-text reference blob', bytes: TINY_BLOB },
  { blob: 'no blob', bytes: null },
])('$blob decodes to null @TS008', ({ bytes }) => {
  expect(decodeAttributedBody(bytes)).toBeNull();
});
