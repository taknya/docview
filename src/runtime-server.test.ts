import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SOURCE = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD = path.join(SOURCE, 'fixtures', 'slow-fs-preload.mjs');

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** 共有ドライブを模した一時directoryで、runtime-server.tsを単独で起動する。fsの同期呼び出しを`slowFsMs`だけ詰まらせられる */
async function startServer(t: TestContext, { slowFsMs = 0 }: { slowFsMs?: number } = {}) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-server-')));
  const root = path.join(base, 'Engineering');
  mkdirSync(path.join(root, 'Issues', 'SOL-1'), { recursive: true });
  mkdirSync(path.join(root, 'Projects', 'P-SOL-15', 'decisions'), { recursive: true });
  writeFileSync(path.join(root, 'Issues', 'SOL-1', 'a.html'), '<title>A</title><p>a</p>');
  writeFileSync(path.join(root, 'Issues', 'SOL-1', 'big.html'), `<p>${'x'.repeat(300_000)}</p>`);
  writeFileSync(path.join(root, 'Projects', 'P-SOL-15', 'decisions', 'x-1.json'), '{}');
  writeFileSync(path.join(root, 'Projects', 'P-SOL-15', 'index.html'), '<p>DRIVE-COPY</p>');
  mkdirSync(path.join(root, 'Projects', 'P-SOL-15', 'notes'));
  writeFileSync(path.join(root, 'Projects', 'P-SOL-15', 'notes', 'n-1.json'), '{}');
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, [path.join(SOURCE, 'runtime-server.ts')], {
    env: {
      PATH: process.env.PATH ?? '',
      ILLUSTRATE_SOURCE_TREE_SHA: 'test',
      ILLUSTRATE_CONFIG: JSON.stringify({
        schemaVersion: 3,
        serviceId: 'sapilio.illustrate',
        host: '127.0.0.1',
        port,
        engineeringRoot: root,
        healthPath: '/__health',
      }),
      SLOW_FS_MS: String(slowFsMs),
      NODE_OPTIONS: `--import ${PRELOAD}`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  t.after(() => {
    child.kill('SIGKILL');
    rmSync(base, { recursive: true, force: true });
  });
  const url = (pathname: string) => `http://127.0.0.1:${port}${pathname}`;
  for (let i = 0; i < 100 && !output.includes('server-started'); i += 1) await sleep(50);
  assert.ok(output.includes('server-started'), 'server started');
  /** 応答までの時間（ms）と応答 */
  const timed = async (pathname: string) => {
    const startedAt = performance.now();
    const response = await fetch(url(pathname));
    const body = await response.text();
    return { status: response.status, body, ms: performance.now() - startedAt, response };
  };
  return { timed, logs: () => output, root };
}

test('平常：一覧・manifest・file配信が、前と同じ形で返る', async (t) => {
  const { timed } = await startServer(t);
  const index = await timed('/__index.json');
  assert.equal(index.status, 200);
  assert.deepEqual(
    (JSON.parse(index.body) as { file: string }[]).map((entry) => entry.file).sort(),
    ['a.html', 'big.html', 'index.html'],
  );
  assert.ok(index.response.headers.get('x-illustrate-scanned-at'));

  const manifest = await timed('/__cockpit/manifest');
  assert.equal(manifest.status, 200);
  assert.deepEqual(
    (JSON.parse(manifest.body) as { files: { name: string }[] }).files.map((file) => file.name),
    ['x-1.json'],
  );
  // 説明・資料のカード（notes/）は、決定カード（files）とは別の欄に載る
  assert.deepEqual(
    (JSON.parse(manifest.body) as { notes: { name: string }[] }).notes.map((file) => file.name),
    ['n-1.json'],
  );

  // コックピット本体は、共有ドライブの手コピー（ここでは中身の違うindex.html）より、repoのcockpit.htmlを返す
  const cockpit = await timed('/P-SOL-15/index.html');
  assert.equal(cockpit.status, 200);
  assert.match(cockpit.response.headers.get('content-type') ?? '', /text\/html/);
  assert.ok(cockpit.body.includes('Agent Cockpit'));
  assert.ok(!cockpit.body.includes('DRIVE-COPY'));
  assert.equal((await timed('/')).status, 200);

  const media = await timed('/__external-media.json');
  assert.deepEqual(JSON.parse(media.body), { externalMedia: { connected: false } });

  const big = await timed('/SOL-1/big.html');
  assert.equal(big.status, 200);
  assert.equal(big.body.length, '<p></p>'.length + 300_000);
  assert.equal((await timed('/SOL-1/missing.html')).status, 404);
  assert.equal((await timed('/SOL-9/a.html')).status, 404);
});

test('共有ドライブの読みが詰まっても、mainは/・/__health・一覧を即答する', async (t) => {
  const { timed, logs } = await startServer(t, { slowFsMs: 1500 });
  // 走査もfile解決も、1回の呼び出しが1.5秒かかる。その間、fsに触らない応答は止まらない
  const slowFile = timed('/SOL-1/a.html');
  const slowIndex = timed('/__index.json');
  for (let round = 0; round < 5; round += 1) {
    for (const pathname of ['/', '/__health', '/__viewer/model.js']) {
      const result = await timed(pathname);
      assert.equal(result.status, 200, pathname);
      assert.ok(result.ms < 300, `${pathname} は即答する（${Math.round(result.ms)}ms）`);
    }
    await sleep(200);
  }
  // 詰まりが解けた後の応答は、完了すれば本来の中身になる
  assert.equal((await slowFile).status, 200);
  await slowIndex;
  assert.ok(!logs().includes('loop-lag'), 'main threadのloopは塞がらない');
});

const card = (source: string) =>
  JSON.stringify({
    item: 1,
    owner: 'Sapilio',
    ask: '決めますか？',
    see: [{ name: 'モック', src: source }],
    options: [{ name: 'a' }, { name: 'b' }],
  });

interface ManifestBody {
  files: { name: string }[];
  assets: Record<string, Record<string, number | null>> | null;
}

test('manifestに、カードの資料のfileの更新時刻が載り、資料を更新すると変わる', async (t) => {
  const { timed, root } = await startServer(t);
  writeFileSync(
    path.join(root, 'Projects', 'P-SOL-15', 'decisions', 'x-2.json'),
    card('/SOL-1/a.html'),
  );
  const read = async () => JSON.parse((await timed('/__cockpit/manifest')).body) as ManifestBody;
  const until = async (done: (body: ManifestBody) => boolean) => {
    for (let i = 0; i < 160; i += 1) {
      const body = await read();
      if (done(body)) return body;
      await sleep(100);
    }
    return read();
  };
  const first = await until(
    (body) => typeof body.assets?.['x-2.json']?.['/SOL-1/a.html'] === 'number',
  );
  const before = first.assets?.['x-2.json']?.['/SOL-1/a.html'];
  assert.equal(typeof before, 'number', '資料のfileの更新時刻が載る');
  assert.deepEqual(first.assets?.['x-1.json'], {}, '資料の無いカード（読めないfileも）は空');

  const later = new Date(Date.now() + 60_000);
  utimesSync(path.join(root, 'Issues', 'SOL-1', 'a.html'), later, later);
  const changed = await until((body) => body.assets?.['x-2.json']?.['/SOL-1/a.html'] !== before);
  assert.notEqual(
    changed.assets?.['x-2.json']?.['/SOL-1/a.html'],
    before,
    '資料の更新が反映される',
  );
});

test('共有ドライブが詰まっても、資料の走査はmanifestの応答を遅くしない', async (t) => {
  const { timed, root } = await startServer(t, { slowFsMs: 1500 });
  writeFileSync(
    path.join(root, 'Projects', 'P-SOL-15', 'decisions', 'x-2.json'),
    card('/SOL-1/a.html'),
  );
  // 最初の一覧が出るまでは待つ（1回の読みが1.5秒かかる）。出た後は、資料の走査が終わっていなくても即答する
  for (let i = 0; i < 6 && (await timed('/__cockpit/manifest')).status !== 200; i += 1);
  for (let round = 0; round < 6; round += 1) {
    const result = await timed('/__cockpit/manifest');
    assert.equal(result.status, 200);
    assert.ok(result.ms < 300, `manifestは即答する（${Math.round(result.ms)}ms）`);
    await sleep(300);
  }
});
