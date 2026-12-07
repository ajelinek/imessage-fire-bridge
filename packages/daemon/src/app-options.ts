// The options a BridgeApp is made with, and its default timings.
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
  /** Production passes {} (the login keychain and the real `security`). */
  keychain: Omit<KeychainOptions, 'account'>;
  openBrowser: (url: URL) => void | Promise<void>;
  logger: Logger;
  /** Production maps this to Electron's app.exit. */
  exit: (code: number) => void;
  /** How long a browser sign-in waits before returning to Signed out. */
  signInTimeoutMs?: number;
  /** How long to wait before retrying after the bridge could not be reached. */
  retryDelayMs?: number;
  /** The fetch for calls to the bridge's public address (not Firebase's traffic); the global fetch when omitted. */
  fetch?: FetchLike;
  /** Used only to name an outage (network down vs. bridge unreachable); online when omitted. */
  isOnline?: () => boolean;
  /** Defaults to the shared API_VERSION; tests override it. */
  apiVersion?: number;
  /** Resolves with the index of the button the owner chose. */
  confirm: (alert: ConfirmAlert) => Promise<number>;
  /** Paths and timings for live message sync and captioning; no sync when omitted. */
  messageSync?: MessageSyncPaths;
  /** How queued texts are sent while linked with message sync. */
  send?: SendOptions;
  /** Reports the Mac's time zone to the bridge each time the link opens; not sent when omitted. */
  ownerTimezone?: OwnerTimezoneOptions;
  /** macOS permission probes and poll; the check is inert when omitted (every permission unknown, no poll). */
  permissions?: PermissionCheckOptions;
};
/** An open send request's fields as the bridge stores them; `to` and `text` must never be logged. */
export type SendRequestFields = Readonly<Record<string, unknown>>;

export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1_000;
export const OUTAGE_RETRY_DELAY_MS = 30 * 1_000;
