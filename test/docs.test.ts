// ユーザーから見た動きを守るtest：資料を作る・一覧に載る・URLを返す・画面の探す/未読。

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createIllustrationIndex } from '../src/index-scan.ts';
import { createDoc, generateDocId } from '../src/new-doc.ts';
import { resolveServedFile, setNamespaces } from '../src/path-policy.ts';
import { runCli } from '../src/program.ts';
import {
  configureIds,
  findEntry,
  hashFor,
  isUnread,
  linearUrl,
  boxesOf,
  searchBoxes,
  titleOf,
} from '../src/viewer-model.js';

const NAMESPACES = [{ prefix: 'ABC-', directory: 'Issues', kind: 'issue' as const }];

function workspace() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'docview-test-')));
  const engineering = path.join(root, 'Engineering');
  mkdirSync(engineering);
  const config = path.join(root, 'config');
  mkdirSync(path.join(config, 'docview'), { recursive: true });
  writeFileSync(
    path.join(config, 'docview', 'config.json'),
    JSON.stringify({ engineeringRoot: engineering, namespaces: NAMESPACES, stateDir: path.join(root, 'state') }),
  );
  return { engineering, env: { HOME: root, XDG_CONFIG_HOME: config } as NodeJS.ProcessEnv };
}

async function cli(env: NodeJS.ProcessEnv, ...argv: string[]) {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    cwd: '/',
    env,
    runner: undefined as never,
    ngrok: undefined as never,
    io: { stdout: (text: string) => (out += text), stderr: (text: string) => (err += text) },
  });
  return { code, out, err };
}

test('IDは6文字のCrockford Base32の小文字（i・l・o・uを含まない）', () => {
  for (let index = 0; index < 500; index += 1) assert.match(generateDocId(), /^[0-9a-hjkmnp-tv-z]{6}$/);
});

test('docview new：箱とindex.htmlを作り、id・dir・urlを返す。題と関係は標準のHTMLで書く', async () => {
  const { engineering, env } = workspace();
  const { code, out } = await cli(env, 'new', '--title', 'A & <B>', '--ref', 'item:518', '--ref', 'ABC-1', '--json');
  assert.equal(code, 0);
  const result = JSON.parse(out);
  assert.match(result.id, /^[0-9a-hjkmnp-tv-z]{6}$/);
  assert.equal(result.dir, path.join(engineering, 'Reports', result.id));
  assert.equal(result.url, `http://localhost:41783/#${result.id}`);
  const html = readFileSync(path.join(result.dir, 'index.html'), 'utf8');
  assert.match(html, /<title>A &amp; &lt;B&gt;<\/title>/);
  assert.match(html, /<meta name="docview:ref" content="item:518">/);
  assert.match(html, /<meta name="docview:ref" content="ABC-1">/);
});

test('同時に作ってもIDは重ならない（既にある箱は作り直す）', () => {
  const { engineering } = workspace();
  const queue = ['aaaaaa', 'aaaaaa', 'bbbbbb'];
  const next = () => queue.shift() as string;
  const first = createDoc({ engineeringRoot: engineering, title: '1', idSource: next });
  const second = createDoc({ engineeringRoot: engineering, title: '2', idSource: next });
  assert.deepEqual([first.id, second.id], ['aaaaaa', 'bbbbbb']);
  assert.match(readFileSync(path.join(first.dir, 'index.html'), 'utf8'), /<title>1<\/title>/);
});

test('docview resolve <id>：資料のURLを返す', async () => {
  const { env } = workspace();
  const made = JSON.parse((await cli(env, 'new', '--title', 't', '--json')).out);
  const { code, out } = await cli(env, 'resolve', made.id);
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).viewerUrl, `http://localhost:41783/#${made.id}`);
});

test('一覧：資料の箱は題・関係・箱の中の最新時刻で載り、旧の箱もそのまま載る', async () => {
  const { engineering } = workspace();
  setNamespaces(NAMESPACES);
  const doc = createDoc({ engineeringRoot: engineering, title: '新しい資料', refs: ['item:518'] });
  const old = new Date('2026-01-01T00:00:00Z');
  utimesSync(path.join(doc.dir, 'index.html'), old, old);
  writeFileSync(path.join(doc.dir, 'fig.png'), 'x');
  const latest = new Date('2026-02-01T00:00:00Z');
  utimesSync(path.join(doc.dir, 'fig.png'), latest, latest);
  mkdirSync(path.join(engineering, 'Issues', 'ABC-7'), { recursive: true });
  writeFileSync(path.join(engineering, 'Issues', 'ABC-7', 'a.html'), '<title>旧の資料</title>');
  mkdirSync(path.join(engineering, 'Issues', 'ABC-7', 'render'));
  writeFileSync(path.join(engineering, 'Issues', 'ABC-7', 'render', 'part.html'), '<p>部品</p>');

  const index = createIllustrationIndex({ engineeringRoot: engineering });
  index.list();
  await index.settled();
  const entries = index.list();
  const found = entries.find((entry) => entry.id === doc.id);
  assert.equal(found?.kind, 'doc');
  assert.equal(found?.title, '新しい資料');
  assert.deepEqual(found?.refs, ['item:518']);
  assert.equal(found?.mtime, latest.getTime());
  assert.equal(entries.find((entry) => entry.id === 'ABC-7')?.title, '旧の資料');
  // サブフォルダの中（部品）は一覧に載らない
  assert.equal(entries.filter((entry) => entry.id === 'ABC-7').length, 1);
});

test('画面：新旧の資料を題・ID・関係で探せて、#idでも旧の#ID/ファイルでも開け、更新で未読になる', () => {
  configureIds({ issuePrefix: 'ABC-', linear: true });
  const entries = [
    { id: 'k7m2qx', file: 'index.html', mtime: 3000, kind: 'doc' as const, title: '管理方針', refs: ['item:518', 'ABC-9'] },
    { id: 'ABC-7', file: 'sub/a.html', mtime: 1000, title: '旧の資料' },
    { id: 'ABC-7', file: 'b.html', mtime: 2000 },
  ];
  // 一覧の1行は箱。旧の箱（ABC-7）は直下の2本が1行になり、題はissueの題
  const boxes = boxesOf([{ ...entries[1], issueTitle: '開発DB' }, { ...entries[2], issueTitle: '開発DB' }, entries[0]]);
  assert.deepEqual(boxes.map((box) => [box.id, box.title, box.files.length]), [['k7m2qx', '管理方針', 1], ['ABC-7', '開発DB', 2]]);
  assert.equal(searchBoxes(boxes, '').length, 2);
  assert.deepEqual(searchBoxes(boxes, '管理 item:518').map((row) => row.box.id), ['k7m2qx']);
  assert.equal(searchBoxes(boxes, 'abc-9')[0].box.id, 'k7m2qx');
  // 箱の題・IDに当たれば箱だけ。ファイル名に当たれば、当たったファイルを添える（最大数）
  assert.deepEqual(searchBoxes(boxes, '開発DB')[0].files, []);
  const byFile = searchBoxes(boxes, 'abc-7 b.html');
  assert.deepEqual(byFile.map((row) => row.files.map((file) => file.file)), [['b.html']]);
  assert.equal(hashFor(entries[0]), '#k7m2qx');
  assert.equal(hashFor(entries[1]), '#ABC-7/sub/a.html');
  assert.equal(findEntry(entries, 'k7m2qx'), entries[0]);
  assert.equal(findEntry(entries, 'ABC-7/sub/a.html'), entries[1]);
  assert.equal(findEntry(entries, 'ABC-7'), null);
  assert.equal(titleOf({ id: 'ABC-7', file: 'spec.html', mtime: 1, issueTitle: '開発DB' }), 'spec.html — 開発DB');
  assert.equal(titleOf(entries[1]), '旧の資料');
  assert.equal(linearUrl('ABC-9'), 'https://linear.app/issue/ABC-9');
  assert.equal(linearUrl('item:518'), null);
  assert.equal(isUnread(entries[0], { k7m2qx: 3000 }, 0), false);
  assert.equal(isUnread(entries[0], { k7m2qx: 2000 }, 0), true);
  assert.equal(isUnread(entries[0], {}, 3000), false);
});

test('旧のDocsだけの根では、Docsに作り、Docsの箱も一覧と解決に載る。Reportsができたら、そちらに作る', async () => {
  const { engineering, env } = workspace();
  mkdirSync(path.join(engineering, 'Docs', 'aaaaaa'), { recursive: true });
  writeFileSync(path.join(engineering, 'Docs', 'aaaaaa', 'index.html'), '<title>旧名の資料</title>');
  const before = JSON.parse((await cli(env, 'new', '--title', 'a', '--json')).out);
  assert.equal(before.dir, path.join(engineering, 'Docs', before.id));
  assert.equal(JSON.parse((await cli(env, 'resolve', 'aaaaaa')).out).viewerUrl, 'http://localhost:41783/#aaaaaa');

  mkdirSync(path.join(engineering, 'Reports', 'aaaaaa'), { recursive: true });
  writeFileSync(path.join(engineering, 'Reports', 'aaaaaa', 'index.html'), '<title>新名の資料</title>');
  const after = JSON.parse((await cli(env, 'new', '--title', 'b', '--json')).out);
  assert.equal(after.dir, path.join(engineering, 'Reports', after.id));

  setNamespaces(NAMESPACES);
  const index = createIllustrationIndex({ engineeringRoot: engineering });
  index.list();
  await index.settled();
  const entries = index.list();
  // 同じIDが新旧にあれば新しい名前の箱だけ。旧名だけの箱（before）も載る
  assert.equal(entries.filter((entry) => entry.id === 'aaaaaa').length, 1);
  assert.equal(entries.find((entry) => entry.id === 'aaaaaa')?.title, '新名の資料');
  assert.ok(entries.some((entry) => entry.id === before.id));
});

test('入れ子の置き場（Archive/Issues）の箱も一覧に載り、URLで引ける。symlinkの置き場は配らない', async () => {
  const { engineering } = workspace();
  const nested = [{ prefix: 'ABC-', directory: 'Archive/Issues', kind: 'issue' as const }];
  setNamespaces(nested);
  mkdirSync(path.join(engineering, 'Archive', 'Issues', 'ABC-7'), { recursive: true });
  writeFileSync(path.join(engineering, 'Archive', 'Issues', 'ABC-7', 'a.html'), '<title>凍結した資料</title>');
  const index = createIllustrationIndex({ engineeringRoot: engineering });
  index.list();
  await index.settled();
  assert.equal(index.list().find((entry) => entry.id === 'ABC-7')?.title, '凍結した資料');
  const served = resolveServedFile({ engineeringRoot: engineering, id: 'ABC-7', relativeFile: 'a.html' });
  assert.equal(served.absolutePath, path.join(engineering, 'Archive', 'Issues', 'ABC-7', 'a.html'));

  // 3階層・絶対path・..は設定として受け付けない
  for (const directory of ['A/B/C', '/abs', '../x', 'A/../B']) {
    assert.throws(() => setNamespaces([{ prefix: 'ABC-', directory, kind: 'issue' }]));
  }
  setNamespaces(nested);

  // 置き場の途中がsymlinkなら、外のfileは配らない
  const outside = path.join(path.dirname(engineering), 'outside');
  mkdirSync(path.join(outside, 'ABC-9'), { recursive: true });
  writeFileSync(path.join(outside, 'ABC-9', 'a.html'), 'x');
  symlinkSync(outside, path.join(engineering, 'Archive', 'Link'));
  setNamespaces([{ prefix: 'ABC-', directory: 'Archive/Link', kind: 'issue' }]);
  assert.throws(() => resolveServedFile({ engineeringRoot: engineering, id: 'ABC-9', relativeFile: 'a.html' }));
  setNamespaces(NAMESPACES);
});
