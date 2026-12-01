// attributedBody blobs as Messages writes them when the text column is NULL: a typedstream-archived NSAttributedString.
// The short and medium blobs are the iphone plugin's reference blobs, byte for byte (its tests/test_server.py). Other
// texts are archived in the same form by `attributedBody`, which swaps the medium blob's string run for the given
// text: its byte length (one byte below 0x80, 0x81 + uint16 LE, or 0x82 + uint32 LE), the UTF-8 bytes, and the
// attribute run's UTF-16 length, encoded the same way.

export const SHORT_BLOB = Buffer.from(
  '040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e' +
    '67008484084e534f626a656374008592848484084e53537472696e67019484012b0159868402694901' +
    '01928484840c4e5344696374696f6e617279009484016901928496961d5f5f6b494d4d657373616765' +
    '506172744174747269627574654e616d658692848484084e534e756d626572008484074e5356616c75' +
    '65009484012a84999900868686',
  'hex',
);
export const SHORT_TEXT = 'Y';

export const MEDIUM_BLOB = Buffer.from(
  '040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e' +
    '67008484084e534f626a656374008592848484084e53537472696e67019484012b194f6b2c206e70' +
    '2c207468616e6b7320666f7220747279696e6786840269490119928484840c4e5344696374696f6e' +
    '617279009484016901928496961d5f5f6b494d4d657373616765506172744174747269627574654e' +
    '616d658692848484084e534e756d626572008484074e5356616c7565009484012a84999900868686',
  'hex',
);
export const MEDIUM_TEXT = 'Ok, np, thanks for trying';

// The iphone plugin's malformed and tiny non-text reference blobs (its tests/test_server.py): neither holds a text.
export const MALFORMED_BLOB = Buffer.from('deadbeefcafebabe', 'hex');
export const TINY_BLOB = Buffer.from('040b', 'hex');

// The medium blob around its string run: up to the 0x01 0x2B marker, then the attribute run's header after the
// string bytes, then everything after the run's length.
export const MARKER = Buffer.from([0x01, 0x2b]);
const RUN_HEADER = Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01]);
const BEFORE_STRING = MEDIUM_BLOB.subarray(0, MEDIUM_BLOB.indexOf(MARKER) + MARKER.length);
const AFTER_RUN_LENGTH = MEDIUM_BLOB.subarray(MEDIUM_BLOB.indexOf(RUN_HEADER) + RUN_HEADER.length + 1);

/** This text archived as Messages archives it in attributedBody, in the reference blobs' form. */
export function attributedBody(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([BEFORE_STRING, typedLength(bytes.length), bytes, RUN_HEADER, typedLength(text.length), AFTER_RUN_LENGTH]);
}

/** UTF-8 text of exactly `byteLength` bytes that starts with one space and ends in two. */
export function textOfBytes(byteLength: number): string {
  const body = 'Long message, sent whole: 0123456789. '.repeat(Math.ceil(byteLength / 38)).slice(0, byteLength - 3).trimEnd();
  return ` ${body.padEnd(byteLength - 3, '.')}  `;
}

// typedstream's length prefix: one byte below 0x80, else 0x81 + uint16 LE, else 0x82 + uint32 LE.
function typedLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length <= 0xffff) return withPrefix(0x81, 2, length);
  return withPrefix(0x82, 4, length);
}

function withPrefix(prefix: number, size: 2 | 4, value: number): Buffer {
  const out = Buffer.alloc(1 + size);
  out[0] = prefix;
  out.writeUIntLE(value, 1, size);
  return out;
}
