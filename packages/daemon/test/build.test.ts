// F003 TSM005: the app's build command, run for real for the emulator and production builds into temp output
// directories. A recording launchctl stands in for /bin/launchctl and a temp directory for ~/Library/LaunchAgents, so
// the test never installs a LaunchAgent or touches launchd. F024 TS007: each build stamps a fresh build id into the
// app. The production build reads the owner's web config from a stand-in for their deployed site's
// /__/firebase/init.json, so it needs no network.
import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { expect, test } from 'vitest';
import { buildApp } from '../scripts/build-app.mjs';
import * as webConfigModule from '../../function/src/web-config.js';
import { bridgeTarget, parseBridgeConfig, parseBuildId } from '../src/bridge.js';

const run = promisify(execFile);
const CODESIGN = '/usr/bin/codesign';
const PLUTIL = '/usr/bin/plutil';
// Each full build (compile, stage production dependencies, package and sign Electron from its download cache):
// about 15 s here, with headroom for a cold Electron download.
const BUILD_TIMEOUT_MS = 600_000;
// An owner's project, and the web config its deployed Hosting site serves at /__/firebase/init.json.
const OWNER_PROJECT = 'owner-bridge-1234';
const OWNER_WEB_CONFIG = {
  apiKey: 'owner-api-key',
  authDomain: `${OWNER_PROJECT}.firebaseapp.com`,
  projectId: OWNER_PROJECT,
  appId: '1:1234:web:abcd',
  messagingSenderId: '1234',
};

test(
  'one build command makes a signed menu-bar-only app and installs its KeepAlive LaunchAgent, reloading it on a rebuild @TS009 @happyPath',
  async () => {
    // Given the shared workspace is installed.
    const dirs = { outDir: await mkdtemp(join(tmpdir(), 'daemon-app-')), launchAgentsDir: await mkdtemp(join(tmpdir(), 'daemon-agents-')) };
    try {
      const launchctl = recordingLaunchctl();
      const uid = process.getuid?.();

      // When the owner runs the app's build command for the emulator build.
      const built = await buildApp({ target: 'emulator', ...dirs, launchctl: launchctl.run });

      // Then a signed menu-bar app is produced whose signature verifies on this Mac.
      await expect(run(CODESIGN, ['--verify', '--deep', '--strict', built.appPath])).resolves.toBeDefined();
      // And no other process can run the app's binary as plain Node (inheriting its privacy grants): the Node fuses are
      // off, and Electron loads the app only from app.asar, checked against its integrity hash.
      const fuses = await getCurrentFuseWire(built.executablePath);
      expect({
        runAsNode: fuses[FuseV1Options.RunAsNode],
        nodeOptions: fuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
        inspect: fuses[FuseV1Options.EnableNodeCliInspectArguments],
        asarIntegrity: fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation],
        onlyAsar: fuses[FuseV1Options.OnlyLoadAppFromAsar],
      }).toEqual({ runAsNode: FuseState.DISABLE, nodeOptions: FuseState.DISABLE, inspect: FuseState.DISABLE, asarIntegrity: FuseState.ENABLE, onlyAsar: FuseState.ENABLE });
      // And the app is marked to show no Dock icon, with the integrity hash of its app.asar.
      const info = await plistJson(join(built.appPath, 'Contents', 'Info.plist'));
      expect(info).toMatchObject({ LSUIElement: true, ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256' } } });
      // And nothing ships outside that integrity check: no app.asar.unpacked, whose files (the bridge address among
      // them) any process of the owner's could rewrite.
      await expect(access(join(built.appPath, 'Contents', 'Resources', 'app.asar.unpacked'))).rejects.toThrow();
      // And the app's bridge address is the emulator's Hosting address, with no address for the owner to type.
      // Read back through the app's own read path, so a drift between the build's write and the app's read fails here.
      const bridge = parseBridgeConfig(await readFile(built.configPath, 'utf8'));
      const emulator = bridgeTarget('emulator');
      expect(bridge.baseUrl.href).toBe(emulator.baseUrl.href);
      expect(bridge.emulators).toEqual(emulator.emulators);
      // And every module the app's compiled code imports at run time ships in the app, so it starts without a missing
      // module (type-only imports compile away; the build strips every other bridge module).
      expect(await unresolvedImports(join(dirs.outDir, 'stage'))).toEqual([]);
      // And a per-user LaunchAgent definition starts it at login and restarts it only when it did not exit successfully.
      expect(built.plistPath).toBe(join(dirs.launchAgentsDir, `${built.label}.plist`));
      expect(await plistJson(built.plistPath)).toEqual({
        Label: built.label,
        ProgramArguments: [built.executablePath],
        RunAtLoad: true,
        KeepAlive: { SuccessfulExit: false },
      });
      expect(built.executablePath).toBe(join(built.appPath, 'Contents', 'MacOS', String(info['CFBundleExecutable'])));
      await expect(access(built.executablePath)).resolves.toBeUndefined();
      // And the build install step plan loads the LaunchAgent for the owner's session.
      expect(launchctl.calls).toEqual([['bootstrap', `gui/${uid}`, built.plistPath]]);

      // When the owner runs the app's build command again.
      const buildId = await builtId(built);
      launchctl.calls.length = 0;
      const rebuilt = await buildApp({ target: 'emulator', ...dirs, launchctl: launchctl.run });

      // Then the build install step plan unloads the previous job before it loads the new one.
      expect(launchctl.calls).toEqual([
        ['bootout', `gui/${uid}/${rebuilt.label}`],
        ['bootstrap', `gui/${uid}`, rebuilt.plistPath],
      ]);
      // And (F024 TS007) each build holds a build id, read back through the app's own read path, and the two differ.
      const buildIds = [buildId, await builtId(rebuilt)];
      expect(buildIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true);
      expect(buildIds[0]).not.toBe(buildIds[1]);
    } finally {
      await Promise.all(Object.values(dirs).map((dir) => rm(dir, { recursive: true, force: true })));
    }
  },
  BUILD_TIMEOUT_MS,
);

test(
  "a production build points the app at the owner's project with the web config their deployed site serves",
  async () => {
    const outDir = await mkdtemp(join(tmpdir(), 'daemon-app-prod-'));
    try {
      // Given the owner's bridge is not deployed yet, the build stops before compiling anything, saying so.
      const missing = buildApp({ target: 'prod', outDir, install: false, project: OWNER_PROJECT, fetch: async () => new Response('', { status: 404 }) });
      await expect(missing).rejects.toThrow('Deploy the bridge first (docs/SETUP.md step 9).');
      // And a site that answers with something other than a web config stops it too, naming the URL it read.
      const notConfig = buildApp({ target: 'prod', outDir, install: false, project: OWNER_PROJECT, fetch: async () => new Response('<html>') });
      await expect(notConfig).rejects.toThrow(`https://${OWNER_PROJECT}.web.app/__/firebase/init.json does not serve a web config`);

      // When the bridge is deployed and the owner builds for production.
      const requested: string[] = [];
      const deployedSite = async (url: string | URL | Request) => (requested.push(String(url)), Response.json(OWNER_WEB_CONFIG));
      const built = await buildApp({ target: 'prod', outDir, install: false, project: OWNER_PROJECT, fetch: deployedSite });

      // Then it read the web config from the owner's deployed Hosting site.
      expect(requested).toEqual([`https://${OWNER_PROJECT}.web.app/__/firebase/init.json`]);
      // And the app's bridge address is the owner's Hosting domain.
      expect(parseBridgeConfig(await readFile(built.configPath, 'utf8')).baseUrl.href).toBe(`https://${OWNER_PROJECT}.web.app/`);
      // And the web-config module the app was packaged from carries the owner's project and web config, the rest as is.
      const packaged: unknown = await import(pathToFileURL(join(outDir, 'stage', 'lib', 'function', 'src', 'web-config.js')).href);
      expect({ ...(packaged as object) }).toEqual({ ...webConfigModule, PROJECT_ID: OWNER_PROJECT, WEB_CONFIG: OWNER_WEB_CONFIG });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  },
  BUILD_TIMEOUT_MS,
);

/** A launchctl that only records the arguments of each call, in order. */
function recordingLaunchctl(): { run: (args: string[]) => Promise<void>; calls: string[][] } {
  const calls: string[][] = [];
  return { run: async (args) => void calls.push(args), calls };
}

/** The build id a built app holds (F024), as the packaged app reads it. */
async function builtId({ buildInfoPath }: { buildInfoPath: string }): Promise<string | undefined> {
  return parseBuildId(await readFile(buildInfoPath, 'utf8'));
}

// Every relative import (static, re-export or dynamic) of a compiled module under the app's lib/ that names no file in
// the app, as `importer -> specifier`.
async function unresolvedImports(appDir: string): Promise<string[]> {
  const libDir = join(appDir, 'lib');
  const modules = (await readdir(libDir, { recursive: true })).filter((path) => path.endsWith('.js')).map((path) => join(libDir, path));
  const missing: string[] = [];
  for (const module of modules) {
    for (const [, specifier] of (await readFile(module, 'utf8')).matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(module), specifier!);
      if (!(await access(target).then(() => true, () => false))) missing.push(`${relative(appDir, module)} -> ${specifier}`);
    }
  }
  return missing;
}

async function plistJson(path: string): Promise<Record<string, unknown>> {
  const { stdout } = await run(PLUTIL, ['-convert', 'json', '-o', '-', path]);
  return JSON.parse(stdout) as Record<string, unknown>;
}
