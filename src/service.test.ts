import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { LocalState } from '@sapilio/dev';

import {
  dataFileFromRequestUrl,
  dataMountsConnected,
  resolveDataFile,
  resolveServedFile,
  servedFileFromRequestUrl,
} from './path-policy.ts';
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

test('HDDの置き場の入口は、設定に持たず、Local Stateのdata/pipeline・data/shorts・data/issuesから得る', (t) => {
  const { localState } = setup(t);
  assert.deepEqual(illustratePaths(localState).dataRoots, {
    pipeline: path.join(localState.root, 'data', 'pipeline'),
    shorts: path.join(localState.root, 'data', 'shorts'),
    issues: path.join(localState.root, 'data', 'issues'),
  });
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

async function startRuntime(
  t: TestContext,
  runtimeServer: string,
  engineeringRoot: string,
  dataRoots?: Record<string, string>,
) {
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
        ...(dataRoots ? { dataRoots } : {}),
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

/** 共有ドライブの走査は裏のworkerが一定間隔で行うので、変更が一覧に入るまで少し待つ */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 100 && !done(value); i += 1) {
    await sleep(100);
    value = await read();
  }
  return value;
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

test('runtime serverはコックピットの置き場の一覧を返し、決定カードのJSONと実物をそのまま配る', async (t) => {
  const { engineeringRoot, writeUnder } = setup(t);
  const cockpit = path.join(engineeringRoot, 'Projects', 'P-SOL-15');
  const writeProject = (file: string, body: string) => writeUnder(cockpit, file, body);
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
  );
  const manifest = async () =>
    (await (await fetch(`http://127.0.0.1:${port}/__cockpit/manifest`)).json()) as {
      files: { name: string; size: number; mtimeMs: number }[];
    };

  // 置き場がまだ無くても、空の一覧を返す
  assert.deepEqual((await manifest()).files, []);

  writeProject('decisions/sapilio-1.json', '{"item":1}');
  writeProject('decisions/.hidden.json', '{}');
  writeProject('decisions/memo.txt', 'x');
  writeProject('assets/spec.html', '<p>spec</p>');
  const first = await eventually(manifest, (m) => m.files.length > 0);
  assert.deepEqual(
    first.files.map((f) => f.name),
    ['sapilio-1.json'],
  );

  // 保存し直すだけで、一覧が変わる（画面はこれで更新を知る）
  writeProject('decisions/sapilio-1.json', '{"item":1,"ask":"changed"}');
  utimesSync(
    path.join(cockpit, 'decisions', 'sapilio-1.json'),
    new Date(Date.now() + 5000),
    new Date(Date.now() + 5000),
  );
  const second = await eventually(
    manifest,
    (m) => JSON.stringify(m.files) !== JSON.stringify(first.files),
  );
  assert.notDeepEqual(second.files, first.files);

  // 決定カードのJSONと実物は、既存の配信（path policy）で読める
  const card = await fetch(`http://127.0.0.1:${port}/P-SOL-15/decisions/sapilio-1.json`);
  assert.equal(card.status, 200);
  assert.match(card.headers.get('content-type') ?? '', /application\/json/);
  assert.equal((await fetch(`http://127.0.0.1:${port}/P-SOL-15/assets/spec.html`)).status, 200);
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
    'cockpit-assets.ts',
    'cockpit-folder.ts',
    'cockpit-model.js',
    'cockpit.html',
    'index-scan.ts',
    'issue-titles.ts',
    'manifest.json',
    'path-policy.ts',
    'runtime-server.ts',
    'scan-service.ts',
    'scan-worker.ts',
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
  assert.equal((await fetch(`http://127.0.0.1:${port}/__cockpit/model.js`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__cockpit/manifest`)).status, 200);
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

/** 外付けHDD（`/Volumes/media`）を、実体のdirectoryと、Local Stateの`data/`からのsymlinkで真似る */
function setupData(t: TestContext) {
  const { base, engineeringRoot, write } = setup(t);
  const disk = path.join(base, 'sapilio-data');
  const dataRoots = {
    pipeline: path.join(base, 'local-state', 'data', 'pipeline'),
    shorts: path.join(base, 'local-state', 'data', 'shorts'),
    issues: path.join(base, 'local-state', 'data', 'issues'),
  };
  mkdirSync(path.join(base, 'local-state', 'data'), { recursive: true });
  for (const mount of ['pipeline', 'shorts', 'issues'] as const) {
    mkdirSync(path.join(disk, mount), { recursive: true });
    symlinkSync(path.join(disk, mount), dataRoots[mount]);
  }
  const put = (mount: 'pipeline' | 'shorts' | 'issues', file: string, body: string | Buffer) => {
    const destination = path.join(disk, mount, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, body);
    return destination;
  };
  return { base, disk, dataRoots, engineeringRoot, write, put };
}

test('request URLは、/data/<置き場>/の相対pathだけを取り出し、知らない置き場やdirectory URLを受け入れない', () => {
  assert.deepEqual(dataFileFromRequestUrl('/data/pipeline/runs/a%20b/audio.m4a?x=1'), {
    mount: 'pipeline',
    relativeFile: 'runs/a b/audio.m4a',
  });
  assert.deepEqual(dataFileFromRequestUrl('/data/shorts/x.mp4'), {
    mount: 'shorts',
    relativeFile: 'x.mp4',
  });
  assert.deepEqual(dataFileFromRequestUrl('/data/issues/SOL-1985/a.mp3'), {
    mount: 'issues',
    relativeFile: 'SOL-1985/a.mp3',
  });
  assert.equal(dataFileFromRequestUrl('/data/backups/x.mp4'), null);
  assert.equal(dataFileFromRequestUrl('/data/pipeline/'), null);
  assert.equal(dataFileFromRequestUrl('/data/pipeline'), null);
  assert.equal(dataFileFromRequestUrl('/SOL-1/data/pipeline/x.mp4'), null);
});

test('HDDの置き場は、入口がsymlinkでも、音声・動画・画像の実体を解決する', (t) => {
  const { dataRoots, put } = setupData(t);
  const audio = put('pipeline', 'runs/episodes/r1/phases/narrate/audio.m4a', 'audio');
  for (const file of ['a.mp4', 'b.webm', 'c.PNG', 'd.svg']) put('shorts', file, 'x');
  assert.equal(
    resolveDataFile({
      dataRoots,
      mount: 'pipeline',
      relativeFile: 'runs/episodes/r1/phases/narrate/audio.m4a',
    }).absolutePath,
    realpathSync(audio),
  );
  for (const file of ['a.mp4', 'b.webm', 'c.PNG', 'd.svg']) {
    assert.ok(resolveDataFile({ dataRoots, mount: 'shorts', relativeFile: file }));
  }
});

test('HDDの置き場は、HTML・JSON・隠しfile・秘密らしい名前・置き場の外・知らない置き場を配らない', (t) => {
  const { base, dataRoots, put } = setupData(t);
  put('pipeline', 'page.html', '<p>x</p>');
  put('pipeline', 'script.json', '{}');
  put('pipeline', 'noext', 'x');
  put('pipeline', '.hidden/a.mp3', 'x');
  put('pipeline', '.a.mp3', 'x');
  put('pipeline', 'secret/a.mp3', 'x');
  put('pipeline', 'client-secret.png', 'x');
  put('pipeline', 'ok.mp3', 'x');
  writeFileSync(path.join(base, 'outside.mp3'), 'outside');
  const resolve = (relativeFile: string, mount = 'pipeline') =>
    resolveDataFile({ dataRoots, mount, relativeFile });
  for (const file of [
    'page.html',
    'script.json',
    'noext',
    '.hidden/a.mp3',
    '.a.mp3',
    'secret/a.mp3',
    'client-secret.png',
    '../outside.mp3',
    '../../outside.mp3',
    '/etc/passwd.mp3',
    'ok.mp3/..',
    'missing.mp3',
    '',
  ]) {
    assert.throws(() => resolve(file), Error, file);
  }
  assert.throws(() => resolve('ok.mp3', 'backups'));
  assert.throws(() => resolve('ok.mp3', '__proto__'));
});

test('HDDの置き場の中から、外・HTML・隠しfileを指すsymlinkは配らない。中のmediaへのsymlinkは配る', (t) => {
  const { base, disk, dataRoots, put } = setupData(t);
  writeFileSync(path.join(base, 'outside.mp3'), 'outside');
  put('shorts', 'real.mp4', 'video');
  put('shorts', 'page.html', '<p>x</p>');
  put('shorts', '.hidden.mp4', 'x');
  symlinkSync(path.join(base, 'outside.mp3'), path.join(disk, 'shorts', 'to-outside.mp3'));
  symlinkSync(path.join(disk, 'shorts', 'page.html'), path.join(disk, 'shorts', 'to-html.png'));
  symlinkSync(path.join(disk, 'shorts', '.hidden.mp4'), path.join(disk, 'shorts', 'to-hidden.mp4'));
  symlinkSync(path.join(disk, 'shorts', 'real.mp4'), path.join(disk, 'shorts', 'alias.mp4'));
  for (const file of ['to-outside.mp3', 'to-html.png', 'to-hidden.mp4']) {
    assert.throws(
      () => resolveDataFile({ dataRoots, mount: 'shorts', relativeFile: file }),
      Error,
      file,
    );
  }
  assert.equal(
    resolveDataFile({ dataRoots, mount: 'shorts', relativeFile: 'alias.mp4' }).absolutePath,
    realpathSync(path.join(disk, 'shorts', 'real.mp4')),
  );
});

test('HDDの入口が無い・リンク先が無い（外れている）ときは投げ、つながっているかはfalseになる', (t) => {
  const { disk, dataRoots, put } = setupData(t);
  put('pipeline', 'a.mp3', 'x');
  assert.equal(dataMountsConnected(dataRoots), true);
  rmSync(path.join(disk, 'pipeline'), { recursive: true });
  assert.throws(() => resolveDataFile({ dataRoots, mount: 'pipeline', relativeFile: 'a.mp3' }));
  assert.equal(dataMountsConnected(dataRoots), false);
  assert.equal(dataMountsConnected({}), false);
  assert.throws(() => resolveDataFile({ dataRoots: {}, mount: 'pipeline', relativeFile: 'a.mp3' }));
});

test('runtime serverは、HDDの音声・動画・画像をRange付きで配り、HTML・JSON・隠しfile・置き場の外は404にする', async (t) => {
  const { base, disk, dataRoots, engineeringRoot, put } = setupData(t);
  const audio = Buffer.from('0123456789abcdef');
  put('pipeline', 'runs/episodes/r1/phases/narrate/audio.m4a', audio);
  put('shorts', '2026-11-x/builds/a/a.mp4', 'video-body');
  put('shorts', 'cover.png', 'png-body');
  put('issues', 'SOL-1/a.mp3', 'issue-audio');
  put('pipeline', 'runs/script.json', '{}');
  put('pipeline', 'runs/page.html', '<p>x</p>');
  put('pipeline', 'runs/.hidden.mp3', 'x');
  put('pipeline', 'runs/client-secret.mp3', 'x');
  writeFileSync(path.join(base, 'outside.mp3'), 'outside');
  symlinkSync(path.join(base, 'outside.mp3'), path.join(disk, 'pipeline', 'runs', 'link.mp3'));
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
    dataRoots,
  );
  const origin = `http://127.0.0.1:${port}`;
  const url = '/data/pipeline/runs/episodes/r1/phases/narrate/audio.m4a';

  const full = await fetch(`${origin}${url}`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'audio/mp4');
  assert.equal(full.headers.get('cache-control'), 'no-store');
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), audio);
  const partial = await fetch(`${origin}${url}`, { headers: { range: 'bytes=2-5' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), 'bytes 2-5/16');
  assert.equal(await partial.text(), '2345');
  const head = await fetch(`${origin}${url}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '16');
  assert.equal((await fetch(`${origin}${url}`, { headers: { range: 'bytes=99-' } })).status, 416);
  const video = await fetch(`${origin}/data/shorts/2026-11-x/builds/a/a.mp4`);
  assert.equal(video.headers.get('content-type'), 'video/mp4');
  assert.equal(await video.text(), 'video-body');
  assert.equal((await fetch(`${origin}/data/shorts/cover.png`)).status, 200);
  const issueAudio = await fetch(`${origin}/data/issues/SOL-1/a.mp3`);
  assert.equal(issueAudio.status, 200);
  assert.equal(await issueAudio.text(), 'issue-audio');

  for (const notServed of [
    '/data/pipeline/runs/script.json',
    '/data/pipeline/runs/page.html',
    '/data/pipeline/runs/.hidden.mp3',
    '/data/pipeline/runs/client-secret.mp3',
    '/data/pipeline/runs/link.mp3',
    '/data/pipeline/runs/missing.mp3',
    '/data/pipeline/%2e%2e/outside.mp3',
    '/data/pipeline/runs/',
    '/data/backups/x.mp3',
    '/data/pipeline',
    '/data/',
  ]) {
    assert.equal((await fetch(`${origin}${notServed}`)).status, 404, notServed);
  }
  assert.equal((await fetch(`${origin}/data/pipeline/a.mp3`, { method: 'POST' })).status, 405);
  // 一覧に出るのはDriveのHTMLだけ
  assert.deepEqual(await (await fetch(`${origin}/__index.json`)).json(), []);
  assert.deepEqual(await (await fetch(`${origin}/__external-media.json`)).json(), {
    externalMedia: { connected: true },
  });
});

test('runtime serverは、HDDが外れても落ちず、/data/…は404、つながっていないと答え、つなぎ直すと戻る', async (t) => {
  const { disk, dataRoots, engineeringRoot, put, write } = setupData(t);
  write('mock.html', '<p>drive</p>');
  put('pipeline', 'a.mp3', 'audio');
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
    dataRoots,
  );
  const origin = `http://127.0.0.1:${port}`;
  const mediaNow = async () =>
    ((await (await fetch(`${origin}/__external-media.json`)).json()) as { externalMedia: unknown })
      .externalMedia;
  /** つながっているかの確認は裏のworkerが一定間隔で行うので、答えが変わるまで待つ */
  const media = async (connected?: boolean) =>
    eventually(
      mediaNow,
      (value) =>
        connected === undefined || (value as { connected: boolean }).connected === connected,
    );
  assert.equal((await fetch(`${origin}/data/pipeline/a.mp3`)).status, 200);

  const parked = `${disk}-parked`;
  renameSync(disk, parked);
  assert.equal((await fetch(`${origin}/data/pipeline/a.mp3`)).status, 404);
  assert.deepEqual(await media(false), { connected: false });
  assert.equal((await fetch(`${origin}/SOL-1/mock.html`)).status, 200);

  renameSync(parked, disk);
  assert.equal((await fetch(`${origin}/data/pipeline/a.mp3`)).status, 200);
  assert.deepEqual(await media(true), { connected: true });
});

test('runtime serverは、dataRootsの設定が無くても落ちず、/data/…は404でつながっていないと答える', async (t) => {
  const { engineeringRoot } = setup(t);
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
  );
  const origin = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${origin}/data/pipeline/a.mp3`)).status, 404);
  assert.deepEqual(await (await fetch(`${origin}/__external-media.json`)).json(), {
    externalMedia: { connected: false },
  });
});

test('runtime serverは、fileを読めないときも落ちず、続けて応答する（Drive・HDDとも）', async (t) => {
  const { dataRoots, engineeringRoot, put, write } = setupData(t);
  const drive = write('locked.html', '<p>locked</p>');
  write('ok.html', '<p>ok</p>');
  const hdd = put('pipeline', 'locked.mp3', 'audio');
  put('pipeline', 'dir.mp3/inner.mp3', 'x');
  put('pipeline', 'ok.mp3', 'fine');
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
    dataRoots,
  );
  const origin = `http://127.0.0.1:${port}`;
  chmodSync(hdd, 0o000);
  chmodSync(drive, 0o000);
  t.after(() => {
    for (const file of [hdd, drive]) if (existsSync(file)) chmodSync(file, 0o600);
  });
  // 開けなければ、応答を始める前に失敗するので404。権限が効かない環境（root）では飛ばす
  if (process.getuid?.() !== 0) {
    assert.equal((await fetch(`${origin}/data/pipeline/locked.mp3`)).status, 404);
    assert.equal((await fetch(`${origin}/SOL-1/locked.html`)).status, 404);
  }
  // directoryをfileとして読もうとしても、404で落ちない
  assert.equal((await fetch(`${origin}/data/pipeline/dir.mp3`)).status, 404);
  assert.equal((await fetch(`${origin}/data/pipeline/ok.mp3`)).status, 200);
  assert.equal((await fetch(`${origin}/SOL-1/ok.html`)).status, 200);
});

test('runtime serverは、clientが応答の前や途中で切っても落ちない（HDDもDriveも）', async (t) => {
  const { dataRoots, engineeringRoot, put, write } = setupData(t);
  write('big.html', '<p>x</p>'.repeat(200_000));
  put('pipeline', 'big.mp3', Buffer.alloc(8_000_000, 1));
  const port = await startRuntime(
    t,
    path.join(import.meta.dirname, 'runtime-server.ts'),
    engineeringRoot,
    dataRoots,
  );
  // 要求を送った直後に、応答を読まずにsocketを壊す。開く前・流している途中のどちらでも落ちないよう、数を重ねる
  const abort = (route: string) =>
    new Promise<void>((resolve) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`GET ${route} HTTP/1.1\r\nHost: x\r\nRange: bytes=0-\r\n\r\n`);
        socket.destroy();
      });
      socket.once('close', () => resolve());
      socket.on('error', () => {});
    });
  for (let index = 0; index < 100; index += 1) {
    await abort('/data/pipeline/big.mp3');
    await abort('/SOL-1/big.html');
  }
  assert.equal(
    (await fetch(`http://127.0.0.1:${port}/data/pipeline/big.mp3`, { method: 'HEAD' })).status,
    200,
  );
});
