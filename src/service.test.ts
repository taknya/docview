import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import { LocalState } from '@sapilio/dev';

import { resolveServedFile, servedFileFromRequestUrl } from './path-policy.ts';
import {
  configureIllustrate,
  illustratePaths,
  installIllustrateRuntime,
  illustrateStatus,
  loadIllustrateConfig,
  resolveIllustrateFile,
} from './service.ts';

const ISSUE = 'SOL-1';
const PROJECT = 'P-SOL-2';

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const localState = new LocalState(path.join(base, 'local-state'));
  const engineeringRoot = path.join(
    base,
    'GoogleDrive-account',
    'Shared drives',
    'Sapilio',
    'Engineering',
  );
  const issueRoot = path.join(engineeringRoot, 'Issues', ISSUE);
  const projectRoot = path.join(engineeringRoot, 'Projects', PROJECT);
  mkdirSync(issueRoot, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const writeUnder = (root: string, file: string, body: string) => {
    const destination = path.join(root, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, body);
    return destination;
  };
  const write = (file: string, body: string) => writeUnder(issueRoot, file, body);
  const writeProject = (file: string, body: string) => writeUnder(projectRoot, file, body);
  return { base, localState, engineeringRoot, issueRoot, write, writeProject, writeUnder };
}

test('Google DriveのEngineering rootだけをmachine configに保存する', (t) => {
  const { localState, engineeringRoot } = setup(t);

  const configured = configureIllustrate({ localState, engineeringRoot });

  assert.equal(configured.schemaVersion, 3);
  assert.equal(configured.engineeringRoot, engineeringRoot);
  assert.equal(loadIllustrateConfig(localState).engineeringRoot, engineeringRoot);
  assert.equal(
    JSON.parse(readFileSync(illustratePaths(localState).config, 'utf8')).engineeringRoot,
    engineeringRoot,
  );
});

test('設定は人の値の置き場config/services/illustrate.jsonにあり、無ければ置き場の案内をして止まる', (t) => {
  const { localState, engineeringRoot } = setup(t);
  const paths = illustratePaths(localState);
  assert.equal(paths.config, `${localState.root}/config/services/illustrate.json`);
  assert.equal(paths.root, `${localState.root}/state/services/illustrate`);

  assert.throws(
    () => loadIllustrateConfig(localState),
    (error: Error) =>
      error.message.includes('Illustrate config is missing') &&
      error.message.includes(paths.config),
  );

  configureIllustrate({ localState, engineeringRoot });
  assert.equal(existsSync(paths.config), true);
  assert.equal(existsSync(path.join(paths.root, 'config.json')), false, 'stateには置かない');
});

test('configureし直しても、設定のtunnelは残す', (t) => {
  const { localState, engineeringRoot } = setup(t);
  const tunnel = { domain: 'vc.example.com', trafficPolicy: { on_http_request: [] } };
  configureIllustrate({ localState, engineeringRoot });
  const paths = illustratePaths(localState);
  writeFileSync(
    paths.config,
    JSON.stringify({ ...JSON.parse(readFileSync(paths.config, 'utf8')), tunnel }),
  );

  configureIllustrate({ localState, engineeringRoot });

  assert.deepEqual(loadIllustrateConfig(localState).tunnel, tunnel);
});

test('共有ドライブのEngineering以外のdirectoryは公開rootに設定できない', (t) => {
  const { base, localState, engineeringRoot } = setup(t);
  const wrong = path.join(base, 'Engineering');
  mkdirSync(wrong);

  for (const candidate of [wrong, path.join(engineeringRoot, 'Issues')]) {
    assert.throws(
      () => configureIllustrate({ localState, engineeringRoot: candidate }),
      /Shared drives\/Sapilio\/Engineering$/,
    );
  }
});

test('schemaの合わない設定は読まず、configureし直すよう案内する', (t) => {
  const { localState, engineeringRoot } = setup(t);
  const paths = illustratePaths(localState);
  mkdirSync(path.dirname(paths.config), { recursive: true });
  writeFileSync(
    paths.config,
    JSON.stringify({
      schemaVersion: 2,
      serviceId: 'sapilio.illustrate',
      host: '127.0.0.1',
      urlHost: 'localhost',
      port: 41783,
      issuesRoot: path.join(engineeringRoot, 'Issues'),
      healthPath: '/__health',
    }),
  );

  assert.throws(() => loadIllustrateConfig(localState), /Run illustrate configure/);
});

test('issueとprojectのHTMLを、local file URLと識別子のfile routeへ解決する', (t) => {
  const { localState, engineeringRoot, write, writeProject } = setup(t);
  const html = write('mocks/比較 v1.html', '<!doctype html><p>ok</p>');
  const projectHtml = writeProject('ideal.html', '<!doctype html><p>project</p>');
  configureIllustrate({ localState, engineeringRoot });

  const result = resolveIllustrateFile({
    localState,
    id: ISSUE,
    file: 'mocks/比較 v1.html',
  });
  assert.equal(result.absolutePath, html);
  assert.equal(result.localUrl, pathToFileURL(html).href);
  assert.equal(result.route, '/SOL-1/mocks/%E6%AF%94%E8%BC%83%20v1.html');
  assert.equal(result.serverUrl, `http://localhost:41783${result.route}`);
  assert.equal(
    result.viewerUrl,
    'http://localhost:41783/#SOL-1/mocks/%E6%AF%94%E8%BC%83%20v1.html',
  );

  const project = resolveIllustrateFile({ localState, id: PROJECT, file: 'ideal.html' });
  assert.equal(project.absolutePath, projectHtml);
  assert.equal(project.localUrl, pathToFileURL(projectHtml).href);
  assert.equal(project.route, '/P-SOL-2/ideal.html');
  assert.equal(project.serverUrl, 'http://localhost:41783/P-SOL-2/ideal.html');
  assert.equal(project.viewerUrl, 'http://localhost:41783/#P-SOL-2/ideal.html');
});

test('entry fileはHTMLだけを受け入れる', (t) => {
  const { localState, engineeringRoot, write } = setup(t);
  write('data.json', '{}');
  configureIllustrate({ localState, engineeringRoot });

  assert.throws(
    () => resolveIllustrateFile({ localState, id: ISSUE, file: 'data.json' }),
    /entry file must be HTML/,
  );
});

test('識別子は自分の種類のdirectoryだけを指し、形の違う識別子は受け入れない', (t) => {
  const { engineeringRoot, writeUnder } = setup(t);
  writeUnder(path.join(engineeringRoot, 'Projects', 'SOL-1'), 'misplaced.html', '<p>x</p>');
  writeUnder(path.join(engineeringRoot, 'Issues', 'P-SOL-2'), 'misplaced.html', '<p>x</p>');
  writeUnder(path.join(engineeringRoot, 'Issues', 'SOL-0'), 'mock.html', '<p>x</p>');
  writeUnder(path.join(engineeringRoot, 'Projects', 'P-SOL-0'), 'mock.html', '<p>x</p>');
  writeUnder(path.join(engineeringRoot, 'Projects', 'P-1'), 'mock.html', '<p>x</p>');

  for (const id of [ISSUE, PROJECT]) {
    assert.throws(
      () => resolveServedFile({ engineeringRoot, id, relativeFile: 'misplaced.html' }),
      /ENOENT/,
    );
  }
  for (const id of ['SOL-0', 'P-SOL-0', 'P-1']) {
    assert.throws(
      () => resolveServedFile({ engineeringRoot, id, relativeFile: 'mock.html' }),
      /invalid Illustrate id/,
    );
  }
});

test('server path policyはassetを許可し、traversal・hidden・secret・symlinkを拒否する', (t) => {
  const { base, engineeringRoot, issueRoot, write } = setup(t);
  const image = write('assets/cover.png', 'png');
  write('.hidden.html', '<p>hidden</p>');
  write('client-secret.json', '{}');
  const outside = path.join(base, 'outside.html');
  writeFileSync(outside, '<p>outside</p>');
  symlinkSync(outside, path.join(issueRoot, 'linked.html'));
  const resolve = (relativeFile: string) =>
    resolveServedFile({ engineeringRoot, id: ISSUE, relativeFile });

  assert.equal(resolve('assets/cover.png').absolutePath, image);
  assert.throws(() => resolve('../outside.html'), /traverse/);
  assert.throws(() => resolve('.hidden.html'), /hidden or sensitive/);
  assert.throws(() => resolve('client-secret.json'), /hidden or sensitive/);
  assert.throws(() => resolve('linked.html'), /symlinks/);
});

test('request URLは識別子とexact fileを取り出し、directory URLと形の違う識別子を受け入れない', () => {
  assert.deepEqual(servedFileFromRequestUrl('/SOL-42/mock%20v1.html?x=1'), {
    id: 'SOL-42',
    relativeFile: 'mock v1.html',
  });
  assert.deepEqual(servedFileFromRequestUrl('/P-SOL-2/ideal.html'), {
    id: 'P-SOL-2',
    relativeFile: 'ideal.html',
  });
  assert.equal(servedFileFromRequestUrl('/SOL-42/'), null);
  assert.equal(servedFileFromRequestUrl('/SOL-X/mock.html'), null);
  assert.equal(servedFileFromRequestUrl('/P-1/mock.html'), null);
});

async function startRuntime(t: TestContext, runtimeServer: string, engineeringRoot: string) {
  const port = 52000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [runtimeServer], {
    env: {
      ...process.env,
      ILLUSTRATE_CONFIG: JSON.stringify({
        schemaVersion: 3,
        serviceId: 'sapilio.illustrate',
        host: '127.0.0.1',
        port,
        engineeringRoot,
        healthPath: '/__health',
      }),
      ILLUSTRATE_SOURCE_TREE_SHA: 'a'.repeat(40),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));
  await new Promise((resolve, reject) => {
    child.stdout?.once('data', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`runtime exited before start: ${code}`)));
  });
  return port;
}

test('runtime serverはGoogle Drive上のissueとprojectのHTMLを変更せずに配信する', async (t) => {
  const { engineeringRoot, write, writeProject, writeUnder } = setup(t);
  const body = '<!doctype html><script>window.answer = 42</script>';
  write('mock.html', body);
  const projectBody = '<!doctype html><p>project</p>';
  writeProject('ideal.html', projectBody);
  writeUnder(path.join(engineeringRoot, 'Projects', 'SOL-1'), 'misplaced.html', '<p>x</p>');
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
  );

  const response = await fetch(`http://127.0.0.1:${port}/SOL-1/mock.html`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
  const partial = await fetch(`http://127.0.0.1:${port}/SOL-1/mock.html`, {
    headers: { range: 'bytes=0-8' },
  });
  assert.equal(partial.status, 206);
  assert.equal(await partial.text(), '<!doctype');
  assert.equal((await fetch(`http://127.0.0.1:${port}/SOL-1/`)).status, 404);
  const project = await fetch(`http://127.0.0.1:${port}/P-SOL-2/ideal.html`);
  assert.equal(project.status, 200);
  assert.equal(await project.text(), projectBody);
  assert.equal((await fetch(`http://127.0.0.1:${port}/SOL-1/misplaced.html`)).status, 404);
});

test('installはruntimeのfileだけをcopyし、copyした先で単独に起動できる', async (t) => {
  const { localState, engineeringRoot, write } = setup(t);
  const body = '<!doctype html><p>installed</p>';
  write('mock.html', body);
  configureIllustrate({ localState, engineeringRoot });

  const installed = installIllustrateRuntime({
    localState,
    sourceRoot: import.meta.dirname,
    sha: 'b'.repeat(40),
  });
  assert.equal(installed.activated, true);
  assert.deepEqual(readdirSync(installed.runtimeDirectory).sort(), [
    'index-scan.ts',
    'issue-titles.ts',
    'manifest.json',
    'path-policy.ts',
    'runtime-server.ts',
    'viewer-model.js',
    'viewer.html',
  ]);

  const port = await startRuntime(
    t,
    path.join(installed.runtimeDirectory, 'runtime-server.ts'),
    engineeringRoot,
  );
  const response = await fetch(`http://127.0.0.1:${port}/SOL-1/mock.html`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), body);
  // copyした先でも、ビューアとその一覧が単独で動く
  const viewer = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(viewer.status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__index.json`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__viewer/model.js`)).status, 200);
});

test('runtime serverの入口はビューアで、一覧は`/__index.json`、画面の部品は`/__viewer/model.js`で返す', async (t) => {
  const { engineeringRoot, write, writeProject, writeUnder } = setup(t);
  write('mock.html', '<!doctype html><title>モック</title>');
  write('proto/inner.html', '<p>inner</p>');
  write('data.json', '{}');
  write('.hidden.html', '<p>x</p>');
  writeProject('ideal.html', '<p>project</p>');
  writeUnder(path.join(engineeringRoot, 'Projects', 'SOL-1'), 'misplaced.html', '<p>x</p>');
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
  );
  const origin = `http://127.0.0.1:${port}`;

  const viewer = await fetch(`${origin}/`);
  assert.equal(viewer.status, 200);
  assert.match(viewer.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(viewer.headers.get('cache-control'), 'no-store');
  assert.match(await viewer.text(), /\/__viewer\/model\.js/);

  const index = await fetch(`${origin}/__index.json`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(index.headers.get('cache-control'), 'no-store');
  type Entries = { id: string; file: string; title?: string }[];
  const entries = (await index.json()) as Entries;
  assert.deepEqual(entries.map(({ id, file }) => `${id}/${file}`).sort(), [
    'P-SOL-2/ideal.html',
    'SOL-1/mock.html',
    'SOL-1/proto/inner.html',
  ]);
  // 題名は裏で読むので、読めた後の一覧に入る
  let titled: Entries = entries;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    titled = (await (await fetch(`${origin}/__index.json`)).json()) as Entries;
    if (titled.find(({ file }) => file === 'mock.html')?.title) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(titled.find(({ file }) => file === 'mock.html')?.title, 'モック');

  const model = await fetch(`${origin}/__viewer/model.js`);
  assert.equal(model.status, 200);
  assert.match(model.headers.get('content-type') ?? '', /^text\/javascript/);
  assert.match(await model.text(), /export function groupEntries/);

  // 入口の追加で、直URLの配信と404は変わらない
  assert.equal((await fetch(`${origin}/SOL-1/mock.html`)).status, 200);
  assert.equal((await fetch(`${origin}/__viewer/other.js`)).status, 404);
  assert.equal((await fetch(`${origin}/__index.json`, { method: 'POST' })).status, 405);
});

test('登録済みのruntimeは、登録したときのmanifestのfileがそろっていれば、今のsourceのfile一覧が増えていても使える', async (t) => {
  const { localState, engineeringRoot } = setup(t);
  configureIllustrate({ localState, engineeringRoot });
  const sha = 'd'.repeat(40);
  const paths = illustratePaths(localState);
  // ビューアを足す前に登録されたruntime：manifestのfileは2つだけ
  const runtimeDirectory = path.join(paths.runtime, sha);
  mkdirSync(runtimeDirectory, { recursive: true });
  writeFileSync(path.join(runtimeDirectory, 'runtime-server.ts'), '');
  writeFileSync(path.join(runtimeDirectory, 'path-policy.ts'), '');
  writeFileSync(
    path.join(runtimeDirectory, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      serviceId: 'sapilio.illustrate',
      sourceTreeSha: sha,
      files: ['runtime-server.ts', 'path-policy.ts'],
    }),
  );
  writeFileSync(paths.activeRuntime, JSON.stringify({ schemaVersion: 1, sourceTreeSha: sha }));

  const status = await illustrateStatus(localState);
  assert.equal(status.configuredSourceTreeSha, sha);

  rmSync(path.join(runtimeDirectory, 'path-policy.ts'));
  await assert.rejects(() => illustrateStatus(localState), /runtime bundle is incomplete/);
});
