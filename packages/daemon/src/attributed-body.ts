// The text inside a message's attributedBody blob (a typedstream-archived NSAttributedString), for rows whose text
// column is NULL. A port of the iphone plugin's decoder (skills/imessage/references/attributed-body.md): the string
// run follows the 0x01 0x2B marker, or failing that a length prefix shortly after the "NSString" class name; its
// length is one byte below 0x80, 0x81 + uint16 LE, or 0x82 + uint32 LE; its bytes are UTF-8, kept exactly (no trim).
// It reads only the common single-string case, never throws and never logs: anything else is null.

const MIN_BLOB_BYTES = 20;
const TYPEDSTREAM_MAGIC = [0x04, 0x0b] as const;
const STRING_MARKER = Buffer.from([0x01, 0x2b]);
const NSSTRING = Buffer.from('NSString');
// The fallback looks for a length prefix this many bytes past "NSString", for a run shorter than the cap.
const FALLBACK_WINDOW_BYTES = 50;
const FALLBACK_MAX_RUN_BYTES = 100_000;
const ONE_BYTE_LENGTH_BELOW = 0x80;
const TWO_BYTE_LENGTH = 0x81;
const FOUR_BYTE_LENGTH = 0x82;
// Strict UTF-8 that keeps a leading byte-order mark, so the text is byte for byte what was archived.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CONTROL_CHARS = /[\x00-\x08]/;
// Python's str.isprintable() for one character: not a control, format, unassigned or separator character, or a space.
const PRINTABLE_CHAR = /[^\p{C}\p{Z}]| /u;

/** The blob's text exactly as archived, or null when the blob is missing, malformed or not the single-string form. */
export function decodeAttributedBody(blob: Uint8Array | null): string | null {
  if (!blob || blob.length < MIN_BLOB_BYTES || blob[0] !== TYPEDSTREAM_MAGIC[0] || blob[1] !== TYPEDSTREAM_MAGIC[1]) return null;
  const bytes = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const offset = lengthOffset(bytes);
  const run = offset < 0 ? undefined : stringRun(bytes, offset);
  return (run && utf8(run)) || null;
}

// Where the string run's length prefix starts: right after the marker, else the first plausible text past "NSString".
function lengthOffset(bytes: Buffer): number {
  const marker = bytes.indexOf(STRING_MARKER);
  if (marker >= 0) return marker + STRING_MARKER.length;
  const nsString = bytes.indexOf(NSSTRING);
  if (nsString < 0) return -1;
  const end = Math.min(nsString + FALLBACK_WINDOW_BYTES, bytes.length - 1);
  for (let offset = nsString + NSSTRING.length; offset < end; offset++) {
    const run = stringRun(bytes, offset);
    const text = run && run.length < FALLBACK_MAX_RUN_BYTES ? utf8(run) : null;
    if (text !== null && looksLikeText(text)) return offset;
  }
  return -1;
}

// The non-empty run of bytes the length prefix at this offset describes, when it fits in the blob.
function stringRun(bytes: Buffer, offset: number): Buffer | undefined {
  const prefix = readLength(bytes, offset);
  if (!prefix || prefix.length <= 0 || prefix.dataOffset + prefix.length > bytes.length) return undefined;
  return bytes.subarray(prefix.dataOffset, prefix.dataOffset + prefix.length);
}

function readLength(bytes: Buffer, offset: number): { length: number; dataOffset: number } | undefined {
  const first = bytes[offset];
  if (first === undefined) return undefined;
  if (first < ONE_BYTE_LENGTH_BELOW) return { length: first, dataOffset: offset + 1 };
  const size = first === TWO_BYTE_LENGTH ? 2 : first === FOUR_BYTE_LENGTH ? 4 : 0;
  if (size === 0 || offset + 1 + size > bytes.length) return undefined;
  return { length: bytes.readUIntLE(offset + 1, size), dataOffset: offset + 1 + size };
}

function utf8(bytes: Buffer): string | null {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

function looksLikeText(text: string): boolean {
  return PRINTABLE_CHAR.test(text) && !CONTROL_CHARS.test(text);
}
