// F026: the owner docs (README.md and docs/SETUP.md) name only pnpm scripts that exist in the package they run in,
// and the guide names the real signing secret, database id and connector path. F024 TS008: its setup check walks through
// the Permissions check; F027 TS012: and the Health Check, which the README's Get started points to. Pure file reads: no
// emulator.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { REPO_ROOT } from '../scripts/package.mjs';

const DOCS = ['README.md', 'docs/SETUP.md'];
// pnpm's own commands, which the docs run directly and which are not package scripts.
const PNPM_COMMANDS = new Set(['install', 'exec', 'dlx']);
// The upstream project's host and auth domain, which the code once pinned and no doc may carry.
const UPSTREAM_VALUES = ['imessage-fire-bridge.web.app', 'imessage-fire-bridge.firebaseapp.com'];

const read = (path: string): string => readFileSync(join(REPO_ROOT, path), 'utf8');
const guide = (): string => read('docs/SETUP.md');

/** Every pnpm invocation in a doc's code (inline spans and fenced blocks), as the package dir and script it runs. */
function pnpmScripts(markdown: string): { dir: string; script: string }[] {
  const code = [...markdown.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`\n]+)`/g)].map((match) => match[1] ?? match[2] ?? '');
  const invocations = code.flatMap((text) => [...text.matchAll(/\bpnpm\s+(?:--dir\s+(\S+)\s+)?(?:run\s+)?([a-z][\w:-]*)/g)]);
  return invocations
    .map(([, dir = '.', script = '']) => ({ dir, script }))
    .filter(({ script }) => !PNPM_COMMANDS.has(script));
}

test.each(DOCS)('every pnpm script %s names exists in the package it runs in', (doc) => {
  const invocations = pnpmScripts(read(doc));
  expect(invocations.length).toBeGreaterThan(0);
  for (const { dir, script } of invocations) {
    const { scripts } = JSON.parse(read(join(dir, 'package.json'))) as { scripts: Record<string, string> };
    expect(Object.keys(scripts), `${doc}: pnpm ${dir === '.' ? '' : `--dir ${dir} `}run ${script}`).toContain(script);
  }
});

test('the guide deploys with the one-command deploy and builds the Mac app for production', () => {
  const scripts = pnpmScripts(guide()).map(({ dir, script }) => `${dir} ${script}`);
  expect(scripts).toEqual(expect.arrayContaining(['. deploy', 'packages/daemon build:app']));
  expect(guide()).toContain('build:app --target prod');
});

test('the guide names the real signing secret, database id, connector path and runtime service account', () => {
  const secret = read('packages/function/src/index.ts').match(/defineSecret\('(\w+)'\)/)?.[1];
  const mcpPath = read('packages/function/src/index.ts').match(/const mcpUrl = new URL\('(\/[\w-]+)', baseUrl\)/)?.[1];
  const account = read('packages/function/src/index.ts').match(/`([\w-]+)@\$\{project\}\.iam\.gserviceaccount\.com`/)?.[1];
  const database = (JSON.parse(read('firebase.json')) as { firestore: { database: string }[] }).firestore[0]?.database;
  expect([secret, mcpPath, account, database]).not.toContain(undefined);
  expect(guide()).toContain(`${account}@<your-project-id>.iam.gserviceaccount.com`);
  expect(guide()).toContain(`firebase functions:secrets:set ${secret}`);
  expect(guide()).toContain(`firebase firestore:databases:create ${database} `);
  expect(guide()).toContain(`https://<your-project-id>.web.app${mcpPath}`);
});

test('the guide\'s setup check walks through the Permissions check and the Health Check, which the README points to @F024-TS008 @F027-TS012', () => {
  const check = guide().split('## 14. Check your setup')[1]?.split('\n## ')[0] ?? '';
  expect(check).toContain('**Permissions**');
  expect(check).toContain('**Open System Settings**');
  expect(check).toContain('**Run Health Check…**');
  expect(check).not.toContain('<!--');
  expect(check).not.toMatch(/F02[47]/);
  const getStarted = read('README.md').split('## Get started')[1]?.split('\n## ')[0] ?? '';
  expect(getStarted).toContain('Health Check');
});

test.each(DOCS)('%s uses placeholders, never the upstream project host or auth domain', (doc) => {
  const text = read(doc);
  for (const upstream of UPSTREAM_VALUES) expect(text).not.toContain(upstream);
});

test('the guide has the owner choose their project with the Firebase CLI, editing no source', () => {
  expect(guide()).toContain('firebase use --add <your-project-id>');
  expect(guide()).not.toMatch(/web-config\.ts|PROJECT_ID|WEB_CONFIG/);
});
