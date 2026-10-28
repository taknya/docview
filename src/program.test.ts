import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { FakeRunner, LocalState, readJsonFile, writeJsonAtomic } from '@sapilio/dev';
import { fakeNgrok } from '@sapilio/dev/fake-ngrok';

import { TUNNEL_DOMAIN, writeIllustrateConfig } from './fixtures/tunnel-config.ts';
import { buildProgram, createContext, runCli } from './program.ts';
import { illustratePaths } from './service.ts';

// serverは起動しない。固定portの常駐serverに触れる`status`・`ensure-running`はここでは確かめない。

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-cli-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = path.join(base, 'worktree');
  mkdirSync(worktree);
  const engineeringRoot = path.join(base, 'Drive', 'Shared drives', 'Sapilio', 'Engineering');
  const issueRoot = path.join(engineeringRoot, 'Issues', 'SOL-7');
  mkdirSync(issueRoot, { recursive: true });
  writeFileSync(path.join(issueRoot, 'mock.html'), '<!doctype html><p>mock</p>');
  const localState = new LocalState(path.join(base, 'local-state'));
  const runner = new FakeRunner()
    .on(`git -C ${worktree} rev-parse --show-toplevel`, { stdout: `${worktree}\n` })
    .on(`git -C ${worktree} rev-parse --git-dir`, { stdout: '.git/worktrees/w\n' })
    .on(`git -C ${worktree} rev-parse --git-common-dir`, { stdout: '.git\n' });
  const fake = fakeNgrok();
  let stdout = '';
  let stderr = '';
  const context = createContext({
    cwd: worktree,
    env: { SAPILIO_HOME: localState.root },
    runner,
    ngrok: () => fake.ngrok,
    io: { stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) },
  });
  /** `bin/illustrate`と同じ入口。終了codeと、stdoutのJSON・stderrを返す */
  const run = async (...argv: string[]) => {
    stdout = '';
    stderr = '';
    const code = await runCli(argv, context);
    return { code, stderr, output: stdout ? JSON.parse(stdout) : null };
  };
  return { base, localState, engineeringRoot, fake, program: () => buildProgram(context), run };
}

function record(localState: LocalState) {
  return readJsonFile<{ domain: string }>(illustratePaths(localState).tunnelRecord);
}

test('命令は、配信の設定・起動・状態・外部公開・maintenance', (t) => {
  const { program } = setup(t);
  assert.deepEqual(
    program().commands.map((command) => command.name()),
    [
      'configure',
      'install',
      'resolve',
      'ensure-running',
      'status',
      'publish',
      'unpublish',
      'stop-maintenance',
      'upgrade-maintenance',
    ],
  );
});

test('configureは--confirmを要り、共有ドライブのEngineeringを設定する', async (t) => {
  const { engineeringRoot, run } = setup(t);
  const refused = await run('configure', '--engineering-root', engineeringRoot);
  assert.equal(refused.code, 2);
  assert.equal(refused.stderr, 'illustrate configure requires --confirm\n');

  const configured = await run('configure', '--engineering-root', engineeringRoot, '--confirm');
  assert.equal(configured.code, 0, configured.stderr);
  assert.equal(configured.output.command, 'illustrate configure');
  assert.equal(configured.output.engineeringRoot, engineeringRoot);
  assert.equal(configured.output.port, 41783);
});

test('resolveはlocal fileとserverのURLを返し、--externalはtunnelが設定どおりのときだけ返す', async (t) => {
  const { base, localState, engineeringRoot, run } = setup(t);
  await run('configure', '--engineering-root', engineeringRoot, '--confirm');

  const resolved = await run('resolve', '--id', 'SOL-7', '--file', 'mock.html');
  assert.equal(resolved.code, 0, resolved.stderr);
  assert.equal(resolved.output.command, 'illustrate resolve');
  assert.equal(resolved.output.serverUrl, 'http://localhost:41783/SOL-7/mock.html');
  assert.equal(resolved.output.viewerUrl, 'http://localhost:41783/#SOL-7/mock.html');
  assert.equal(resolved.output.externalUrl, undefined);
  assert.equal(resolved.output.externalViewerUrl, undefined);

  writeIllustrateConfig(localState, base);
  const external = ['resolve', '--id', 'SOL-7', '--file', 'mock.html', '--external'];
  const notRunning = await run(...external);
  assert.equal(notRunning.code, 1);
  assert.match(notRunning.stderr, /external tunnel is not running/u);

  const illustrateTunnel = {
    role: 'illustrate',
    pid: 1,
    nonce: 'nonce-1',
    domain: TUNNEL_DOMAIN,
    upstream: 'http://127.0.0.1:41783',
  };
  const roleFile = illustratePaths(localState).tunnelRecord;
  writeJsonAtomic(roleFile, { ...illustrateTunnel, upstream: 'http://localhost:9999' });
  const mismatched = await run(...external);
  assert.equal(mismatched.code, 1);
  assert.match(mismatched.stderr, /external tunnel is not running/u);

  writeJsonAtomic(roleFile, illustrateTunnel);
  const running = await run(...external);
  assert.equal(running.code, 0, running.stderr);
  assert.equal(running.output.externalUrl, `https://${TUNNEL_DOMAIN}/SOL-7/mock.html`);
  assert.equal(running.output.externalViewerUrl, `https://${TUNNEL_DOMAIN}/#SOL-7/mock.html`);
});

test('installは--shaのsource treeをruntimeとして登録する', async (t) => {
  const { engineeringRoot, run } = setup(t);
  await run('configure', '--engineering-root', engineeringRoot, '--confirm');

  const installed = await run('install', '--confirm', '--sha', 'c'.repeat(40));
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(installed.output.command, 'illustrate install');
  assert.equal(installed.output.sourceTreeSha, 'c'.repeat(40));
  assert.equal(installed.output.activated, true);
});

test('publishは確認flagなしでtunnelを起こし、動いていれば使い回す', async (t) => {
  const { base, localState, fake, run } = setup(t);
  writeIllustrateConfig(localState, base);

  const first = await run('publish');
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.output.command, 'illustrate publish');
  assert.equal(first.output.action, 'start');
  assert.equal(first.output.url, `https://${TUNNEL_DOMAIN}`);
  assert.equal(record(localState)?.domain, TUNNEL_DOMAIN);

  const second = await run('publish');
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.output.action, 'reuse');
  assert.equal(fake.spawned.length, 1);
});

test('publishは、Google OAuthのallow-listが無ければ終了code 1で止まり、tunnelを起こさない', async (t) => {
  const { base, localState, fake, run } = setup(t);
  writeIllustrateConfig(localState, base, {
    trafficPolicy: { on_http_request: [{ actions: [{ type: 'deny' }] }] },
  });

  const result = await run('publish');

  assert.equal(result.code, 1);
  assert.match(result.stderr, /Google OAuth allow-list/u);
  assert.equal(fake.spawned.length, 0);
});

test('unpublishは確認flagなしでtunnelを止め、公開していなくても成功する', async (t) => {
  const { base, localState, fake, run } = setup(t);
  writeIllustrateConfig(localState, base);
  await run('publish');

  const stopped = await run('unpublish');
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(stopped.output.command, 'illustrate unpublish');
  assert.equal(stopped.output.stopped, true);
  assert.equal(fake.killed.length, 1);
  assert.equal(record(localState), null);

  const again = await run('unpublish');
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.output.stopped, false);
});

test('serverを起動・停止する命令は--confirmを要る', async (t) => {
  const { run } = setup(t);
  for (const command of ['install', 'ensure-running', 'stop-maintenance', 'upgrade-maintenance']) {
    const result = await run(command);
    assert.equal(result.code, 2, command);
    assert.equal(result.stderr, `illustrate ${command} requires --confirm\n`);
  }
});

// --- 文書に書いた`bin/illustrate`の命令 ---

const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DOCUMENT_ROOTS = ['AGENTS.md', '.agents', '.claude/hooks'];
const DOCUMENT_EXTENSIONS = new Set(['.md', '.mdx', '.sh', '.mjs', '.yml', '.yaml', '.json']);

function documentFiles(entry: string): string[] {
  const absolute = path.join(REPOSITORY_ROOT, entry);
  if (!statSync(absolute).isDirectory()) return [entry];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((child) => {
    const relative = path.join(entry, child.name);
    if (child.isDirectory()) return documentFiles(relative);
    return DOCUMENT_EXTENSIONS.has(path.extname(child.name)) ? [relative] : [];
  });
}

test('文書に書いた bin/illustrate の命令は実在する', () => {
  const commands = new Set(buildProgram(createContext()).commands.map((command) => command.name()));
  const missing: string[] = [];
  for (const file of DOCUMENT_ROOTS.flatMap(documentFiles)) {
    const text = readFileSync(path.join(REPOSITORY_ROOT, file), 'utf8');
    for (const match of text.matchAll(/\bbin\/illustrate[ \t]+([a-z][a-z0-9-]*)/g)) {
      const word = match[1] ?? '';
      if (!commands.has(word)) missing.push(`${file}: bin/illustrate ${word}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});
