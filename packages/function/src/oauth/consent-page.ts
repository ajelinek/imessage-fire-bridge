// The /authorize consent page: shows the requesting app's self-chosen name, the origin (scheme and host) it returns to
// and, for a published identity (CIMD), the host that publishes it, before the owner signs in with Google (D04 section 4,
// D05). Client name, origin and host are rendered
// HTML-escaped; the script's data is JSON with '<' escaped, so neither can inject markup. F009: a sign-in for the
// bridge's base URL makes the app the owner's Mac app, so its page warns what that allows and that it signs any other
// Mac app out. The page takes its web config from its Hosting site's /__/firebase/init.json (a reserved URL Hosting
// serves ahead of the bridge's rewrites, for whichever project it is deployed to), so no project's config is embedded.
import { FIREBASE_CDN_VERSION } from '../web-config.js';
import { isFunctionsEmulator } from './clients.js';

/**
 * `macApp`: the sign-in is for the bridge's base URL, so the app becomes the owner's Mac app. `identityUrl`: a CIMD
 * client's published identity URL (its client_id), absent for a self-registered client.
 */
export type ConsentPageInput = { pending: string; clientName: string | undefined; redirectUri: string; macApp: boolean; identityUrl?: string };

/** Sent with the page: the consent page must never be framed (clickjacking). */
export const CONSENT_PAGE_HEADERS = { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' } as const;

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);
const HOST_NOTE = 'Your approval is sent only to this address.';
const LOOPBACK_HOST_NOTE = 'An app running on this computer.';
const PUBLISHER_NOTE = "The app's identity is published on this site.";
const MAC_APP_WARNING =
  '<p class="check mac-app" id="mac-app"><b>This app will act as your Mac app.</b> It can write, change and delete the copy of your messages the bridge keeps, and it receives the texts you send from other apps. Any other Mac app will be signed out.</p>';
// What the page shows when the bridge refuses the sign-in (these statuses) or Google sign-in refuses a
// non-owner account. The page's script reads it from its data, so this is the one place it is defined.
const SIGN_IN_REFUSED = {
  statuses: [401, 403],
  state: 'err',
  prefix: 'Not approved.',
  message: "That Google account isn't this bridge's owner. Nothing was shared.",
};
// What the page shows when Google sign-in or the bridge (this error in its reply) refuses a disabled
// account. Terminal: the button is hidden, since another try with the same account cannot succeed.
const ACCOUNT_DISABLED = {
  error: 'account_disabled',
  state: 'err',
  prefix: 'Account disabled.',
  message:
    'This Google account is turned off for this bridge, so no app can connect with it. Enable it in the Firebase console (Authentication › Users), then connect again from the app. Nothing was shared.',
  terminal: true,
};

export function consentPage(input: ConsentPageInput): string {
  const returnUrl = new URL(input.redirectUri);
  const clientName = input.clientName?.trim() ?? '';
  const clientMarkup = clientName
    ? `<span class="client" id="client">${escapeHtml(clientName)}</span>`
    : '<span class="client missing" id="client">(no name given)</span>';
  const hostNote = LOOPBACK_HOSTNAMES.has(returnUrl.hostname) ? LOOPBACK_HOST_NOTE : HOST_NOTE;
  // By hand: URL.origin is 'null' for custom schemes such as claudeai://. A hostless private-use URI
  // (com.example.app:/cb) shows its scheme and path instead.
  const returnOrigin = returnUrl.host ? `${returnUrl.protocol}//${returnUrl.host}` : `${returnUrl.protocol}${returnUrl.pathname}`;
  const publisherRow = input.identityUrl === undefined ? '' : publisherMarkup(new URL(input.identityUrl).host);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Approve sign-in · iMessage Fire Bridge</title>
<style>${STYLE}</style>
</head><body><main>
<p class="eyebrow">iMessage Fire Bridge</p>
<h1>Connect an app to your messages?</h1>
<p class="lede">An app wants to read, search, and send your iMessages and texts. Check the address below before you sign in.</p>
<dl>
<div class="row row-host"><dt>Returns to</dt><dd><code id="host">${escapeHtml(returnOrigin)}</code><span class="note">${hostNote}</span></dd></div>
${publisherRow}<div class="row"><dt>Calls itself</dt><dd>“${clientMarkup}”<span class="note">The app chose this name. It isn't verified.</span></dd></div>
<div class="row"><dt>Can</dt><dd>Read and search your message history, and send or schedule texts as you.</dd></div>
<div class="row"><dt>Who can approve</dt><dd>Only the bridge owner's Google account.</dd></div>
</dl>
${input.macApp ? MAC_APP_WARNING : ''}
<p class="check">Don't recognize the address, or didn't just connect an app? Close this tab. Nothing is shared until you sign in.</p>
<button id="go" type="button" aria-describedby="host">Sign in with Google to approve</button>
<p id="status" class="status" role="status" tabindex="-1"></p>
</main>
<script type="module">const data = ${pageData(input.pending)};${SCRIPT}</script>
</body></html>`;
}

// The 'Published by' row for a client with a published identity: the host serving it, escaped.
function publisherMarkup(host: string): string {
  return `<div class="row"><dt>Published by</dt><dd><code id="publisher">${escapeHtml(host)}</code><span class="note">${PUBLISHER_NOTE}</span></dd></div>\n`;
}

function pageData(pending: string): string {
  const authEmulator = isFunctionsEmulator() ? process.env['FIREBASE_AUTH_EMULATOR_HOST'] : undefined;
  return JSON.stringify({ pending, authEmulator: authEmulator ? `http://${authEmulator}` : null, refused: SIGN_IN_REFUSED, disabled: ACCOUNT_DISABLED }).replace(/</g, '\\u003c');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

const CDN = `https://www.gstatic.com/firebasejs/${FIREBASE_CDN_VERSION}`;

// The page's one module script; it runs after `const data = {pending, authEmulator, refused, disabled}`. setState(state, prefix, message, buttonLabel):
// a null buttonLabel hides the button and moves focus to the status (terminal states). The button uses
// aria-disabled while busy so it keeps focus.
const SCRIPT = `
import { initializeApp } from '${CDN}/firebase-app.js';
import { connectAuthEmulator, getAuth, GoogleAuthProvider, signInWithPopup } from '${CDN}/firebase-auth.js';
const button = document.getElementById('go');
const status = document.getElementById('status');
const host = document.getElementById('host').textContent;
const auth = await signInAuth();
const provider = new GoogleAuthProvider();
const NOT_OWNER = 'auth/admin-restricted-operation';
const DISABLED = 'auth/user-disabled';
const { refused, disabled } = data;
const closed = ['neutral', 'Not signed in.', 'The Google window was closed. Try again when ready.'];
const FAILURES = {
  'auth/popup-closed-by-user': closed,
  'auth/cancelled-popup-request': closed,
  'auth/popup-blocked': ['err', 'Blocked.', 'Your browser blocked the Google window. Allow pop-ups for this page, then try again.'],
  [NOT_OWNER]: [refused.state, refused.prefix, refused.message],
  [DISABLED]: [disabled.state, disabled.prefix, disabled.message, disabled.terminal],
};
let busy = false;

// Firebase Auth for the project this site's web config names; null, with the page showing why, when it cannot load.
async function signInAuth() {
  try {
    const response = await fetch('/__/firebase/init.json');
    if (!response.ok) throw new Error('http-' + response.status);
    const auth = getAuth(initializeApp(await response.json()));
    if (data.authEmulator) connectAuthEmulator(auth, data.authEmulator, { disableWarnings: true });
    return auth;
  } catch {
    setState('err', 'Something went wrong.', "This page couldn't load its sign-in settings. Reload it to try again.", null);
    return null;
  }
}

function setState(state, prefix, message, buttonLabel) {
  status.dataset.state = state;
  const strong = document.createElement('b');
  strong.textContent = prefix;
  status.replaceChildren(strong, ' ' + message);
  if (buttonLabel === null) {
    button.hidden = true;
    status.focus();
  } else {
    button.textContent = buttonLabel;
  }
}

function fail(code) {
  const [state, prefix, message, terminal] = FAILURES[code] ?? ['err', 'Something went wrong.', 'Try again. (' + code + ')'];
  if (code === NOT_OWNER) provider.setCustomParameters({ prompt: 'select_account' });
  setState(state, prefix, message, terminal ? null : 'Try again with Google');
}

async function approve() {
  const { user } = await signInWithPopup(auth, provider);
  const response = await fetch('authorize-complete', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pending: data.pending, idToken: await user.getIdToken() }),
  });
  const result = await response.json().catch(() => ({}));
  if (result.owner) {
    setState('ok', 'Approved.', 'Returning to ' + host + '…', null);
    setTimeout(() => location.replace(result.redirect), 800);
  } else if (response.status === 400) {
    setState('err', 'Request expired.', 'Go back to the app and connect again.', null);
  } else if (result.error === disabled.error) {
    fail(DISABLED);
  } else {
    fail(refused.statuses.includes(response.status) ? NOT_OWNER : 'http-' + response.status);
  }
}

button.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  button.setAttribute('aria-disabled', 'true');
  setState('busy', 'Signing in.', 'Finish in the Google window.', 'Waiting for Google…');
  try {
    await approve();
  } catch (error) {
    fail(error.code || 'network');
  } finally {
    busy = false;
    button.removeAttribute('aria-disabled');
  }
});
`;

const STYLE = `
:root{color-scheme:light dark;--paper:#FAF8F3;--ink:#1C1B18;--ink-2:#5A564D;--rule:#D9D3C4;
--mark:#FCE7A8;--mark-ink:#1C1B18;--mark-edge:#B7791F;--ok:#1F6B45;--err:#A62B1F;
--serif:ui-serif,"New York",Charter,"Iowan Old Style",Georgia,serif;
--sans:system-ui,-apple-system,"Segoe UI",sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--paper:#181713;--ink:#F1ECE0;--ink-2:#ABA493;--rule:#3A372E;
--mark:#3B2F0C;--mark-ink:#FCE7A8;--mark-edge:#D9A441;--ok:#6FCF97;--err:#FF8A7A}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:1rem/1.5 var(--sans)}
main{max-width:34rem;margin:0 auto;padding:clamp(2rem,10vh,6rem) clamp(1rem,5vw,2rem) 3rem}
.eyebrow{margin:0 0 .75rem;font-size:.8125rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-2)}
h1{margin:0 0 .75rem;font:600 clamp(1.75rem,1.3rem + 2vw,2.25rem)/1.15 var(--serif);letter-spacing:-.01em}
.lede{margin:0 0 2rem;color:var(--ink-2)}
dl{margin:0 0 1.5rem;border-bottom:1px solid var(--rule)}
.row{display:grid;grid-template-columns:7.5rem 1fr;gap:.25rem 1rem;padding:.875rem 0;border-top:1px solid var(--rule)}
.row-host{margin-left:-1rem;padding-left:calc(1rem - 4px);border-left:4px solid var(--mark-edge)}
dt{padding-top:.2rem;font-size:.75rem;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-2)}
dd{margin:0;overflow-wrap:anywhere}
code{font:600 1.125rem/1.6 var(--mono);background:var(--mark);color:var(--mark-ink);padding:.1em .35em;
border-bottom:2px solid var(--mark-edge);-webkit-box-decoration-break:clone;box-decoration-break:clone}
.client{font-weight:600;font-size:1.0625rem}
.client.missing{font-style:italic;font-weight:400;color:var(--ink-2)}
.note{display:block;margin-top:.25rem;font-size:.875rem;color:var(--ink-2)}
.check{margin:0 0 1.5rem;font-size:.9375rem}
.mac-app{padding:.625rem .875rem;border-left:4px solid var(--mark-edge);background:var(--mark);color:var(--mark-ink)}
button{display:block;width:100%;min-height:3rem;padding:.75rem 1rem;border:0;border-radius:6px;
background:var(--ink);color:var(--paper);font:600 1rem/1.2 var(--sans);cursor:pointer}
button[hidden]{display:none}
button:hover:not([aria-disabled=true]){text-decoration:underline;text-underline-offset:.2em}
button[aria-disabled=true]{background:var(--ink-2);cursor:default}
:focus-visible{outline:3px solid var(--ink);outline-offset:3px}
.status{margin:1rem 0 0;padding:.625rem .875rem;border-left:4px solid var(--rule)}
.status:empty{padding:0;border:0}
.status[data-state=busy]{border-color:var(--ink-2)}
.status[data-state=ok]{border-color:var(--ok)}.status[data-state=ok] b{color:var(--ok)}
.status[data-state=err]{border-color:var(--err)}.status[data-state=err] b{color:var(--err)}
@media (max-width:30rem){.row{grid-template-columns:1fr}}
@media (forced-colors:active){code{border:1px solid CanvasText}button{border:2px solid ButtonText}.status{border-left-color:CanvasText}}
`;
