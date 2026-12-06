// Builds the Mac menu-bar app and installs the LaunchAgent that keeps it running (F003 TSM005), in one command:
//   pnpm --dir packages/daemon run build:app [--target emulator|prod] [--project <id>] [--no-install]
// It compiles the daemon, stages it with production dependencies only (`pnpm deploy --prod`, hoisted, so the .app holds
// real directories rather than pnpm's workspace symlinks), and for a production build writes the owner's project and
// web config into the staged web-config module (from the deployed site's /__/firebase/init.json, for the project the
// deploy resolves: --project, else .firebaserc's default). It fixes the bridge address into the stage
// (bridge-config.json, read by main.ts) with a fresh build id beside it (F024, build-info.json), strips the bridge's
// code the compile pulled in for its types (only the three dependency-free leaf modules the app runs stay), and packages
// and signs the .app with @electron/packager: ad hoc by default, with a named identity only when BRIDGE_SIGN_IDENTITY
// is set. The whole app, bridge address included, is packed into app.asar, and the Electron fuses are set so the
// binary loads only that integrity-checked app.asar and cannot be run as plain Node (RunAsNode, NODE_OPTIONS and
// --inspect off), so no other process inherits the app's privacy grants. Then it writes the per-user LaunchAgent and loads it for the owner's session, booting out the previous job
// first on a rebuild. --no-install writes the LaunchAgent definition next to the app instead and runs no launchctl
// step. Output goes to packages/daemon/out (gitignored, rebuilt every run).
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { flipFuses, FuseV1Options, FuseVersion } from '@electron/fuses';
import { packager } from '@electron/packager';
import { isCliEntry } from '../../function/scripts/cli-entry.mjs';
import { resolveProjectId } from '../../function/scripts/deploy.mjs';
import { REPO_ROOT } from '../../function/scripts/package.mjs';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_OUT_DIR = join(PACKAGE_DIR, 'out');
const LAUNCH_AGENTS_DIR = join(homedir(), 'Library', 'LaunchAgents');
// The app's bundle id, and its LaunchAgent's label.
const BUNDLE_ID = 'dev.imessage-fire-bridge.mac';
const SIGN_IDENTITY_ENV = 'BRIDGE_SIGN_IDENTITY';
const AD_HOC_IDENTITY = '-';
const LAUNCHCTL = '/bin/launchctl';
const PLUTIL = '/usr/bin/plutil';
const TARGETS = ['emulator', 'prod'];
// The bridge modules the app runs (lib/function/src): every other compiled bridge file is there only because the app
// imports the router's type (F005), and must not ship.
const BRIDGE_LEAF_MODULES = ['api-contract.js', 'local-time.js', 'web-config.js'];
// The leaf module holding the project and web config (the emulator suite's demo values until a production build
// writes the owner's), and the module the app reads its bridge address from, under the compiled output and the stage.
const WEB_CONFIG_MODULE = join('lib', 'function', 'src', 'web-config.js');
const BRIDGE_MODULE = join('lib', 'daemon', 'src', 'bridge.js');
// What the stage holds that is not part of the app: pnpm's install bookkeeping (.bin holds symlinks the app never
// runs), and TypeScript, which pnpm installs as @trpc/client's peer but only type-checking uses (F005).
const STAGE_IGNORE = [
  /^\/node_modules\/\.bin(\/|$)/,
  /^\/node_modules\/\.modules\.yaml$/,
  /^\/node_modules\/\.pnpm/,
  /^\/node_modules\/(typescript|@typescript)(\/|$)/,
  /^\/pnpm-lock\.yaml$/,
];

/**
 * @typedef {'emulator' | 'prod'} BuildTarget
 * @typedef {(args: string[]) => Promise<void>} Launchctl
 * @typedef {{ appPath: string; executablePath: string; configPath: string; buildInfoPath: string; plistPath: string; label: string }} BuiltApp
 * configPath and buildInfoPath are the staged files packed into app.asar.
 */

/**
 * Builds the app for `target` into `outDir` and, unless `install` is false, installs its LaunchAgent. A production
 * build reads the web config of `project` (resolved as the deploy does) from its deployed site through `fetch`.
 * @param {{ target: BuildTarget; outDir: string; launchAgentsDir?: string; launchctl?: Launchctl; install?: boolean; project?: string; fetch?: typeof fetch }} options
 * @returns {Promise<BuiltApp>}
 */
export async function buildApp({ target, outDir, launchAgentsDir = LAUNCH_AGENTS_DIR, launchctl = runLaunchctl, install = true, project, fetch: siteFetch = fetch }) {
  const webConfig = target === 'prod' ? await deployedWebConfig(resolveProjectId(project), siteFetch) : undefined;
  const plistPath = join(install ? launchAgentsDir : outDir, `${BUNDLE_ID}.plist`);
  const session = `gui/${process.getuid?.()}`;
  if (install && existsSync(plistPath)) await unloadPrevious(launchctl, session);
  const { stageDir, configFile, buildInfoFile } = await stageApp(target, outDir, webConfig);
  const { appPath, executablePath } = await packageApp({ stageDir, outDir });
  writeLaunchAgent(plistPath, executablePath);
  if (install) await launchctl(['bootstrap', session, plistPath]);
  return { appPath, executablePath, configPath: join(stageDir, configFile), buildInfoPath: join(stageDir, buildInfoFile), plistPath, label: BUNDLE_ID };
}

if (isCliEntry(import.meta.url)) await main();

async function main() {
  const options = { target: { type: 'string', default: 'emulator' }, project: { type: 'string' }, 'no-install': { type: 'boolean', default: false } };
  const { values } = parseArgs({ options });
  if (!TARGETS.includes(values.target)) throw new Error(`build-app: --target must be one of ${TARGETS.join(', ')}`);
  const target = /** @type {BuildTarget} */ (values.target);
  const built = await buildApp({ target, outDir: DEFAULT_OUT_DIR, install: !values['no-install'], project: values.project });
  console.log(`build-app: ${built.appPath}\nbuild-app: LaunchAgent ${built.plistPath}${values['no-install'] ? ' (not installed)' : ''}`);
}

/** A rebuild unloads the previous job first; one already unloaded (launchctl fails) is not an error. */
async function unloadPrevious(launchctl, session) {
  try {
    await launchctl(['bootout', `${session}/${BUNDLE_ID}`]);
  } catch (error) {
    console.log(`build-app: no previous ${BUNDLE_ID} job to boot out (${error instanceof Error ? error.message : String(error)})`);
  }
}

/** The owner's web config, as their deployed Hosting site serves it (the /__/firebase/init.json the consent page reads). */
async function deployedWebConfig(projectId, siteFetch) {
  const url = `https://${projectId}.web.app/__/firebase/init.json`;
  const response = await siteFetch(url).catch(() => undefined);
  if (!response?.ok) {
    throw new Error(`build-app: no web config at ${url} (${response ? `HTTP ${response.status}` : 'unreachable'}). Deploy the bridge first (docs/SETUP.md step 9).`);
  }
  const webConfig = await response.json().catch(() => undefined);
  // Not JSON, not an object (a JSON array or primitive has no such fields) or missing either string field.
  if (typeof webConfig?.apiKey !== 'string' || typeof webConfig.authDomain !== 'string') {
    throw new Error(`build-app: ${url} does not serve a web config (a JSON object with string apiKey, authDomain and projectId)`);
  }
  if (webConfig.projectId !== projectId) throw new Error(`build-app: ${url} serves project ${webConfig.projectId}, not ${projectId}`);
  return webConfig;
}

// The compiled daemon with its production dependencies, plus the bridge the build fixes for `target`: a production
// build's `webConfig` replaces the staged demo project and web config.
async function stageApp(target, outDir, webConfig) {
  const stageDir = join(outDir, 'stage');
  execFileSync('pnpm', ['run', 'build'], { cwd: PACKAGE_DIR, stdio: 'inherit' });
  rmSync(stageDir, { recursive: true, force: true });
  const deploy = ['--filter', '@imessage-fire-bridge/daemon', 'deploy', '--prod', '--config.node-linker=hoisted', stageDir];
  execFileSync('pnpm', deploy, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (webConfig) await writeWebConfig(stageDir, webConfig);
  // The staged module, so the build resolves the address (with the owner's project) and writes its id exactly as the
  // app's own code reads them.
  const { BRIDGE_CONFIG_FILE, BUILD_INFO_FILE, bridgeConfigJson, bridgeTarget, buildInfoJson } = await import(pathToFileURL(join(stageDir, BRIDGE_MODULE)).href);
  writeFileSync(join(stageDir, BRIDGE_CONFIG_FILE), bridgeConfigJson(bridgeTarget(target)));
  // F024: a fresh id per build, so the app can tell it was rebuilt (and must be allowed again in System Settings).
  writeFileSync(join(stageDir, BUILD_INFO_FILE), buildInfoJson(`${new Date().toISOString()}-${randomUUID()}`));
  stripBridgeCode(stageDir);
  return { stageDir, configFile: BRIDGE_CONFIG_FILE, buildInfoFile: BUILD_INFO_FILE };
}

// Rewrites the staged web-config module with the owner's project and web config, keeping its other exports.
async function writeWebConfig(stageDir, webConfig) {
  const compiled = await import(pathToFileURL(join(PACKAGE_DIR, WEB_CONFIG_MODULE)).href);
  const values = { ...compiled, PROJECT_ID: webConfig.projectId, WEB_CONFIG: webConfig };
  const source = Object.entries(values).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};\n`);
  writeFileSync(join(stageDir, WEB_CONFIG_MODULE), source.join(''));
}

// Leaves only the leaf modules under the stage's lib/function, and fails the build if any other bridge file remains.
function stripBridgeCode(stageDir) {
  const bridgeDir = join(stageDir, 'lib', 'function');
  const sourceDir = join(bridgeDir, 'src');
  for (const entry of readdirSync(sourceDir)) if (!BRIDGE_LEAF_MODULES.includes(entry)) rmSync(join(sourceDir, entry), { recursive: true, force: true });
  const kept = BRIDGE_LEAF_MODULES.map((module) => join('src', module)).sort();
  const left = readdirSync(bridgeDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath.slice(bridgeDir.length + 1), entry.name))
    .sort();
  if (left.join() !== kept.join()) throw new Error(`build-app: the staged app holds bridge files beyond its leaf modules: ${left.join(', ')}`);
}

async function packageApp({ stageDir, outDir }) {
  const { productName, devDependencies } = JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8'));
  const [appDir] = await packager({
    dir: stageDir,
    out: outDir,
    overwrite: true,
    platform: 'darwin',
    arch: process.arch,
    name: productName,
    appBundleId: BUNDLE_ID,
    // The stage installs no electron to infer the version from; it is exact-pinned in package.json.
    electronVersion: devDependencies.electron,
    extendInfo: { LSUIElement: true },
    // Nothing unpacked: Electron's integrity check covers app.asar only, so an unpacked file could be rewritten.
    asar: true,
    // Before packager writes the asar integrity digest and signs, so the signature covers the flipped fuses.
    afterCopy: [setFuses],
    // `pnpm deploy --prod` already left production dependencies only.
    prune: false,
    ignore: STAGE_IGNORE,
    osxSign: signOptions(process.env[SIGN_IDENTITY_ENV]),
  });
  const appPath = join(appDir, `${productName}.app`);
  return { appPath, executablePath: join(appPath, 'Contents', 'MacOS', productName) };
}

// Fuses live in the Electron Framework of the not-yet-renamed Electron.app that holds the copied app (`buildPath`).
async function setFuses({ buildPath }) {
  await flipFuses(join(buildPath, '..', '..', '..'), {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
}

function signOptions(identity) {
  if (identity) return { identity, continueOnError: false };
  // Ad hoc: no certificate to validate, and no hardened runtime, whose library validation refuses the
  // ad hoc-signed Electron Framework (it has no team ID).
  return { identity: AD_HOC_IDENTITY, identityValidation: false, continueOnError: false, optionsForFile: () => ({ hardenedRuntime: false }) };
}

// Starts the app at login (RunAtLoad) and restarts it only when it did not exit successfully: a menu Quit
// (exit 0) stays quit until the next login.
function writeLaunchAgent(plistPath, executablePath) {
  const definition = { Label: BUNDLE_ID, ProgramArguments: [executablePath], RunAtLoad: true, KeepAlive: { SuccessfulExit: false } };
  mkdirSync(dirname(plistPath), { recursive: true });
  execFileSync(PLUTIL, ['-convert', 'xml1', '-o', plistPath, '-'], { input: JSON.stringify(definition) });
}

async function runLaunchctl(args) {
  execFileSync(LAUNCHCTL, args, { stdio: 'inherit' });
}
