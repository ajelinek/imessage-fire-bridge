// Tracks which macOS permissions the app holds, and whether one seen granted this run is now lost. No probe ever prompts
// or launches Messages; the background poll probes Automation only while granted, since an undecided one could prompt.
// Inert with no options. Nothing here logs: a probe's error can quote row data or osascript's output.
import { join } from 'node:path';
import { ChatDb } from './chat-db.js';
import { runProcess, type RunProcess } from './keychain.js';
import { appleScriptErrorNumber, OSASCRIPT } from './send-core.js';

export type PermissionId = 'fullDiskAccess' | 'automation' | 'accessibility';
export type PermissionStatus = 'granted' | 'missing' | 'unknown';
export type PermissionView = { id: PermissionId; status: PermissionStatus };
/** checkedAt is epoch ms, undefined before the first check finishes. */
export type PermissionsView = { checkedAt: number | undefined; checking: boolean; permissions: PermissionView[] };
export type PermissionCheckOptions = {
  /** Must never prompt (main passes isTrustedAccessibilityClient(false)); unknown when omitted. */
  accessibility?: () => boolean;
  /** Defaults to opening chat.db in messagesDir read-only; unknown with neither. */
  fullDiskAccess?: () => boolean;
  messagesDir?: string | undefined;
  run?: RunProcess;
  pollMs?: number;
};

/** In the order the panel lists them. */
export const PERMISSION_IDS: readonly PermissionId[] = ['fullDiskAccess', 'automation', 'accessibility'];
export const SETTINGS_URLS: Readonly<Record<PermissionId, string>> = {
  fullDiskAccess: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};
/** Talks to Messages only while it is already running, so the probe never launches it. */
export const AUTOMATION_PROBE_SCRIPT = `if application "Messages" is running then
  tell application "Messages" to count of accounts
  return "checked"
end if
return "notRunning"`;

const POLL_MS = 60_000;
const CHAT_DB = 'chat.db';
// Refusals: errAEEventNotPermitted (-1743) and errAEEventWouldRequireUserConsent (-1744).
const CHECKED = 'checked';
const NOT_RUNNING = 'notRunning';
const REFUSED_NUMBERS: ReadonlySet<string | undefined> = new Set(['-1743', '-1744']);
// 'keep' means Messages was not running, so the last known Automation status stands.
type ProbeAnswer = PermissionStatus | 'keep';
type Check = { explicit: boolean; done: Promise<void> };

export class PermissionCheck {
  private readonly statuses = new Map<PermissionId, PermissionStatus>(PERMISSION_IDS.map((id) => [id, 'unknown']));
  private readonly seenGranted = new Set<PermissionId>();
  private checkedAt: number | undefined;
  private running: Check | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options?: PermissionCheckOptions) {}

  get view(): PermissionsView {
    const permissions = PERMISSION_IDS.map((id) => ({ id, status: this.status(id) }));
    return { checkedAt: this.checkedAt, checking: this.running !== undefined, permissions };
  }

  /** Whether a permission seen granted in this run is now missing: the menu-bar badge's source. */
  get lost(): boolean {
    return [...this.seenGranted].some((id) => this.status(id) === 'missing');
  }

  /** Whether the last check found Full Disk Access off, so nothing in the Messages folder can be read. */
  get noFullDiskAccess(): boolean {
    return this.status('fullDiskAccess') === 'missing';
  }

  /** Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * An explicit check runs every probe; a background one probes Automation only while granted. Overlapping checks share
   * the one in flight, except an explicit one queues behind a background one. Never rejects.
   */
  check(explicit = true): Promise<void> {
    if (this.options === undefined) return Promise.resolve();
    if (this.running === undefined) return this.begin(explicit);
    if (this.running.explicit || !explicit) return this.running.done;
    return this.running.done.then(() => this.check(true));
  }

  start(): void {
    if (this.options === undefined || this.timer !== undefined) return;
    this.timer = setInterval(() => void this.check(false), this.options.pollMs ?? POLL_MS);
    void this.check(false);
  }

  /** Waits for a check in flight. */
  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running?.done;
  }

  private begin(explicit: boolean): Promise<void> {
    const done = this.probeAll(explicit).finally(() => {
      this.running = undefined;
      this.changed();
    });
    this.running = { explicit, done };
    this.changed();
    return done;
  }

  private async probeAll(explicit: boolean): Promise<void> {
    const automation = explicit || this.status('automation') === 'granted' ? await this.probeAutomation() : 'keep';
    const answers: Record<PermissionId, ProbeAnswer> = { fullDiskAccess: this.probeFullDiskAccess(), automation, accessibility: this.probeAccessibility() };
    for (const id of PERMISSION_IDS) this.record(id, answers[id]);
    this.checkedAt = Date.now();
  }

  private record(id: PermissionId, answer: ProbeAnswer): void {
    if (answer === 'keep') return;
    this.statuses.set(id, answer);
    if (answer === 'granted') this.seenGranted.add(id);
  }

  private probeFullDiskAccess(): PermissionStatus {
    const { fullDiskAccess, messagesDir } = this.options ?? {};
    if (fullDiskAccess !== undefined) return grantedIf(fullDiskAccess);
    if (messagesDir === undefined) return 'unknown';
    return grantedIf(() => {
      const chatDb = new ChatDb(join(messagesDir, CHAT_DB));
      try {
        chatDb.maxRowid();
        return true;
      } finally {
        chatDb.close();
      }
    });
  }

  private probeAccessibility(): PermissionStatus {
    const accessibility = this.options?.accessibility;
    return accessibility === undefined ? 'unknown' : grantedIf(accessibility);
  }

  private async probeAutomation(): Promise<ProbeAnswer> {
    const run = this.options?.run ?? runProcess;
    try {
      const { status, stdout, stderr } = await run(OSASCRIPT, ['-e', AUTOMATION_PROBE_SCRIPT], '');
      if (status !== 0) return REFUSED_NUMBERS.has(appleScriptErrorNumber(stderr)) ? 'missing' : 'unknown';
      const answer = stdout.trim();
      return answer === CHECKED ? 'granted' : answer === NOT_RUNNING ? 'keep' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private status(id: PermissionId): PermissionStatus {
    return this.statuses.get(id) ?? 'unknown';
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}

// A probe that throws counts as missing.
function grantedIf(probe: () => boolean): PermissionStatus {
  try {
    return probe() ? 'granted' : 'missing';
  } catch {
    return 'missing';
  }
}
