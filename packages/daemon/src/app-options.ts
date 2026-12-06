// The options a BridgeApp is made with, and the defaults its documented timings fall back to (split from app.ts).
import type { FetchLike } from '@modelcontextprotocol/client';
import type { BridgeTarget } from './bridge.js';
import type { KeychainOptions } from './keychain.js';
import type { Logger } from './logger.js';
import type { ConfirmAlert } from './menu.js';
import type { OwnerTimezoneOptions } from './owner-timezone.js';
import type { PermissionCheckOptions } from './permissions.js';
import type { SendOptions } from './sender.js';
import type { MessageSyncPaths } from './sync.js';

export type AppOptions = {
  bridge: BridgeTarget;
  /** The Keychain to keep the credential in; production passes {} (the login keychain, the real `security`). */
  keychain: Omit<KeychainOptions, 'account'>;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** Ends the process with this exit code; production maps it to Electron's app.exit. */
  exit: (code: number) => void;
  /** How long a browser sign-in waits for the owner before the app returns to Signed out; tests shorten it. */
  signInTimeoutMs?: number;
  /** How long after a restart or a refresh that could not reach the bridge the app tries again; tests shorten it. */
  retryDelayMs?: number;
  /**
   * The least time between the starts of a connected-apps fetch and one a bridge-session refresh or a menu open
   * would start; tests shorten it.
   */
  connectedAppsGapMs?: number;
  /**
   * The fetch for every call to the bridge's public address (not Firebase's traffic); the global fetch when omitted.
   */
  fetch?: FetchLike;
  /**
   * Whether the Mac has a network, asked only to name an outage (network down, or bridge unreachable); production
   * passes Electron's net.isOnline, and the Mac counts as online when it is omitted.
   */
  isOnline?: () => boolean;
  /**
   * The API version the app speaks to the bridge; the shared API_VERSION when omitted, as production does. Tests set
   * another.
   */
  apiVersion?: number;
  /**
   * Shows a confirmation alert and resolves with the index of the button the owner chose; production shows the native
   * one.
   */
  confirm: (alert: ConfirmAlert) => Promise<number>;
  /**
   * Where live message sync reads the Mac's Messages and Contacts and keeps its watermark (F005), with its safety-poll,
   * call-timeout, chat-link-wait and (F008) caption-wait timings, the captioner's search path and the system's power
   * events; no sync when omitted. Its data folder also holds the owner's captioning choice (F008).
   */
  messageSync?: MessageSyncPaths;
  /**
   * How the app sends the queued texts while linked with message sync (F012, sender.ts): the osascript runner (the real
   * one when omitted) and the confirmation's grace and poll timings; tests pass a stand-in for Messages and shorten them.
   */
  send?: SendOptions;
  /**
   * Keeps the owner's time zone on the bridge in step with the Mac's while linked (F016, owner-timezone.ts): where the
   * Mac's zone is read (the system's when omitted) and how often it is checked; not kept when omitted. Production passes
   * {}; tests pass a stand-in zone and a short check, or omit it so the app makes no such call.
   */
  ownerTimezone?: OwnerTimezoneOptions;
  /**
   * How the app checks what macOS allows it (F024, permissions.ts): the Accessibility probe (production passes
   * systemPreferences.isTrustedAccessibilityClient(false)), the osascript runner of the Automation probe (the real one
   * when omitted), the Full Disk Access probe (chat.db in messageSync's messagesDir when omitted), the poll, the build id
   * and the data folder for permissions.json (messageSync's when omitted). The check is inert when omitted: every
   * permission unknown, none lost, no poll. Tests pass stand-ins for macOS and a short poll.
   */
  permissions?: PermissionCheckOptions;
};
/** An open send request's fields as the bridge stores them (D03 outbox); `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;

// How long the owner has to finish a browser sign-in before it ends (no design doc fixes a value).
export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1_000;
// How long the app waits to try the bridge again after an outage (no design doc fixes a value).
export const OUTAGE_RETRY_DELAY_MS = 30 * 1_000;
