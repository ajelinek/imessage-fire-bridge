// F005's one-time-code rule, Mac side, for messages in both directions: a message is flagged (isOtp) when its sender is
// a short code or an alphanumeric sender ID rather than an email address or a full phone number, or when its text has
// a standalone 4-8 digit code and a one-time-code keyword. False positives are accepted: a flagged message is still
// stored whole, and only hidden from MCP.

// A short code: 3-8 digits.
const SHORT_CODE = /^\d{3,8}$/;
const LETTER = /[a-z]/i;
// Matched as whole words, case-insensitively; "security code" is covered by "code".
const KEYWORDS = ['code', 'passcode', 'verification', 'verify', 'otp', 'one-time', '2fa', 'two-factor', 'login', 'log in', 'sign in', 'sign-in', 'pin', 'authentication'];
const KEYWORD = new RegExp(`\\b(?:${KEYWORDS.join('|')})\\b`, 'i');
// A letter prefix on a code, as the "G-" in "G-482913".
const CODE_PREFIX = /\b[a-z]-(?=\d)/gi;
// A standalone run of digits, optionally split once by a space or hyphen (as "482 913"), touching no other word or
// hyphen.
const DIGIT_RUN = /(?<![\w-])\d+(?:[ -]\d+)?(?![\w-])/g;
const MIN_CODE_DIGITS = 4;
const MAX_CODE_DIGITS = 8;

/**
 * Whether this message looks like a one-time code: from a short-code or alphanumeric sender, or with a code and a
 * keyword.
 */
export function isOneTimeCode({ senderHandle, text }: { senderHandle: string | null; text: string | null }): boolean {
  return (senderHandle !== null && isShortCodeSender(senderHandle)) || (text !== null && KEYWORD.test(text) && hasCode(text));
}

// A short code, or an alphanumeric sender ID (it has a letter, and no @ as an email address has); a full phone number
// is neither, having no letters and more than 8 digits.
function isShortCodeSender(handle: string): boolean {
  return SHORT_CODE.test(handle) || (LETTER.test(handle) && !handle.includes('@'));
}

function hasCode(text: string): boolean {
  const runs = text.replace(CODE_PREFIX, '').match(DIGIT_RUN) ?? [];
  return runs.some((run) => {
    const digits = run.replace(/\D/g, '').length;
    return digits >= MIN_CODE_DIGITS && digits <= MAX_CODE_DIGITS;
  });
}
