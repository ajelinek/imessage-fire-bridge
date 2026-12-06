// F024: the Mac app's one owner of what macOS allows it (permissions check). It holds each permission's latest status
// (granted, missing, or unknown: not checked yet, or no answer), when it was last checked and whether a check is
// running; which missing permissions were last seen granted under an earlier build of the app (regrant: macOS ties a
// grant to the app's signature, which a rebuild changes; the build id each was last seen granted under is kept in
// permissions.json in the app's data folder, nothing else); and whether a permission seen granted in this run is now
// missing (lost, the menu-bar badge's source). The probes: Full Disk Access opens chat.db read-only and reads one value;
// Accessibility asks macOS whether it trusts the app, never prompting (main passes
// systemPreferences.isTrustedAccessibilityClient(false), so this stays Electron-free); Automation runs a fixed
// AppleScript that tells Messages nothing unless it is already running (it never launches Messages or sends), whose
// answer is granted (Messages answered), missing (-1743 not authorized, -1744 would need consent), the last known answer
// (Messages not running) or unknown (anything else). An explicit check (the Permissions panel opened, Check Again) runs
// every probe; the background poll, from start() until stop(), runs the Automation probe only while Automation is
// granted, since a decided grant never prompts but an undecided one could. Overlapping checks share the one in flight.
// Made with no options, it is inert: all unknown, never lost, no poll. Nothing here logs: a probe's error can quote row
// data or osascript's output.
import { join } from 'node:path';
import { ChatDb } from './chat-db.js';
import { readJsonFile, writeJsonFile } from './json-file.js';
import { runProcess, type RunProcess } from './keychain.js';
import { appleScriptErrorNumber, OSASCRIPT } from './send-core.js';

export type PermissionId = 'fullDiskAccess' | 'automation' | 'accessibility';
export type PermissionStatus = 'granted' | 'missing' | 'unknown';
/** One permission as the check last saw it: its status, and whether it was granted under an earlier build (missing now). */
export type PermissionView = { id: PermissionId; status: PermissionStatus; regrant: boolean };
/** The check's state: when it last finished (epoch ms; undefined before the first), whether one runs, and each permission in order. */
export type PermissionsView = { checkedAt: number | undefined; checking: boolean; permissions: PermissionView[] };
export type PermissionCheckOptions = {
  /** Whether macOS trusts the app for Accessibility, never prompting; unknown when omitted. */
  accessibility?: () => boolean;
  /** Whether chat.db can be read; by default chat.db in messagesDir is opened read-only (unknown with neither). */
  fullDiskAccess?: () => boolean;
  /** Where the Mac's Messages keeps chat.db, for the default Full Disk Access probe. */
  messagesDir?: string | undefined;
  /** The runner of the Automation probe's osascript; the real one when omitted. */
  run?: RunProcess;
  /** How often the background poll checks; a minute when omitted. */
  pollMs?: number;
  /** This build's id (scripts/build-app.mjs); none unpackaged, which never says a permission needs granting again. */
  buildId?: string | undefined;
  /** The app's data folder, for permissions.json; memory only when omitted. */
  userDataDir?: string | undefined;
};

/** The permissions, in the order the panel lists them. */
export const PERMISSION_IDS: readonly PermissionId[] = ['fullDiskAccess', 'automation', 'accessibility'];
/** Each permission's pane in System Settings. */
export const SETTINGS_URLS: Readonly<Record<PermissionId, string>> = {
  fullDiskAccess: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
  automation: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};
/** The Automation probe: tells Messages to count its accounts only while it is running, so it never launches it. */
export const AUTOMATION_PROBE_SCRIPT = `if application "Messages" is running then
  tell application "Messages" to count of accounts
  return "checked"
end if
return "notRunning"`;

// How often the background poll checks (a minute, D02 §2).
const POLL_MS = 60_000;
const PERMISSIONS_FILE = 'permissions.json';
const CHAT_DB = 'chat.db';
// The probe's answers on stdout, and the AppleScript errors that mean Messages refused it: errAEEventNotPermitted
// (-1743) and errAEEventWouldRequireUserConsent (-1744).
const CHECKED = 'checked';
const NOT_RUNNING = 'notRunning';
const REFUSED_NUMBERS: ReadonlySet<string | undefined> = new Set(['-1743', '-1744']);
// A probe's answer: a status, or (Automation with Messages not running) the last known one.
type ProbeAnswer = PermissionStatus | 'keep';
type Check = { explicit: boolean; done: Promise<void> };

export class PermissionCheck {
  private readonly statuses = new Map<PermissionId, PermissionStatus>(PERMISSION_IDS.map((id) => [id, 'unknown']));
  // The permissions seen granted in this run, and the build each was last seen granted under (permissions.json).
  private readonly seenGranted = new Set<PermissionId>();
  private readonly grantedBuilds: Partial<Record<PermissionId, string>>;
  private checkedAt: number | undefined;
  private running: Check | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options?: PermissionCheckOptions) {
    this.grantedBuilds = this.read();
  }

  /** What the check last saw. */
  get view(): PermissionsView {
    const permissions = PERMISSION_IDS.map((id) => ({ id, status: this.status(id), regrant: this.regrant(id) }));
    return { checkedAt: this.checkedAt, checking: this.running !== undefined, permissions };
  }

  /** Whether a permission seen granted in this run is now missing. */
  get lost(): boolean {
    return [...this.seenGranted].some((id) => this.status(id) === 'missing');
  }

  /** Each change to the view, until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Checks now: explicitly (every probe), or as the background poll does (Automation only while granted). A check while
   * one runs shares it, but an explicit one after a background one still in flight runs once that ends. Never rejects.
   */
  check(explicit = true): Promise<void> {
    if (this.options === undefined) return Promise.resolve();
    if (this.running === undefined) return this.begin(explicit);
    if (this.running.explicit || !explicit) return this.running.done;
    return this.running.done.then(() => this.check(true));
  }

  /** Starts the background poll (a check now, then every pollMs), unless it runs or the check is inert. */
  start(): void {
    if (this.options === undefined || this.timer !== undefined) return;
    this.timer = setInterval(() => void this.check(false), this.options.pollMs ?? POLL_MS);
    void this.check(false);
  }

  /** Ends the background poll, waiting for a check in flight. */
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

  // Runs the probes, then records what they answered.
  private async probeAll(explicit: boolean): Promise<void> {
    const automation = explicit || this.status('automation') === 'granted' ? await this.probeAutomation() : 'keep';
    const answers: Record<PermissionId, ProbeAnswer> = { fullDiskAccess: this.probeFullDiskAccess(), automation, accessibility: this.probeAccessibility() };
    const moved = PERMISSION_IDS.filter((id) => this.record(id, answers[id]));
    this.checkedAt = Date.now();
    if (moved.length > 0) this.save();
  }

  // Records a probe's answer; answers whether it moved the build that permission was last seen granted under.
  private record(id: PermissionId, answer: ProbeAnswer): boolean {
    if (answer === 'keep') return false;
    this.statuses.set(id, answer);
    if (answer !== 'granted') return false;
    this.seenGranted.add(id);
    const { buildId } = this.options ?? {};
    if (buildId === undefined || this.grantedBuilds[id] === buildId) return false;
    this.grantedBuilds[id] = buildId;
    return true;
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

  // Missing now, and last seen granted under another build than this one.
  private regrant(id: PermissionId): boolean {
    const { buildId } = this.options ?? {};
    const grantedUnder = this.grantedBuilds[id];
    return this.status(id) === 'missing' && buildId !== undefined && grantedUnder !== undefined && grantedUnder !== buildId;
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  // The builds saved, each a string under a known permission; none for a missing or unreadable file.
  private read(): Partial<Record<PermissionId, string>> {
    const path = this.path();
    const builds = path === undefined ? undefined : readJsonFile(path)?.['builds'];
    if (typeof builds !== 'object' || builds === null) return {};
    const saved = Object.entries(builds).filter(([id, build]) => PERMISSION_IDS.includes(id as PermissionId) && typeof build === 'string');
    return Object.fromEntries(saved) as Partial<Record<PermissionId, string>>;
  }

  // Only a build id moves a saved build, so an unpackaged app stores nothing. A failed write keeps the builds in memory
  // for this run and logs nothing, so a check never rejects.
  private save(): void {
    const path = this.path();
    if (path === undefined) return;
    try {
      writeJsonFile(path, { builds: this.grantedBuilds });
    } catch {
      // The data folder cannot be written; the next build move tries again.
    }
  }

  private path(): string | undefined {
    const userDataDir = this.options?.userDataDir;
    return userDataDir === undefined ? undefined : join(userDataDir, PERMISSIONS_FILE);
  }
}

// Granted when the probe answers true, missing when it answers false or fails.
function grantedIf(probe: () => boolean): PermissionStatus {
  try {
    return probe() ? 'granted' : 'missing';
  } catch {
    return 'missing';
  }
}
