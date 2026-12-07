// The Mac side's one-time-code rule (isOtp): a short-code or alphanumeric sender, or a 4-8 digit code plus a keyword.
// False positives are accepted: a flagged message is still stored whole, and only hidden from MCP.

const SHORT_CODE = /^\d{3,8}$/;
const LETTER = /[a-z]/i;
// Matched as whole words, case-insensitively; "security code" is covered by "code".
const KEYWORDS = ['code', 'passcode', 'verification', 'verify', 'otp', 'one-time', '2fa', 'two-factor', 'login', 'log in', 'sign in', 'sign-in', 'pin', 'authentication'];
const KEYWORD = new RegExp(`\\b(?:${KEYWORDS.join('|')})\\b`, 'i');
// A letter prefix on a code, as the "G-" in "G-482913".
const CODE_PREFIX = /\b[a-z]-(?=\d)/gi;
// Optionally split once by a space or hyphen (as "482 913"), touching no other word or hyphen.
const DIGIT_RUN = /(?<![\w-])\d+(?:[ -]\d+)?(?![\w-])/g;
const MIN_CODE_DIGITS = 4;
const MAX_CODE_DIGITS = 8;

export function isOneTimeCode({ senderHandle, text }: { senderHandle: string | null; text: string | null }): boolean {
  return (senderHandle !== null && isShortCodeSender(senderHandle)) || (text !== null && KEYWORD.test(text) && hasCode(text));
}

// An email address has an @; a full phone number has no letters and more than 8 digits.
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
