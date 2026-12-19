// ユーザーから見た動きを守るtest：資料を作る・一覧に載る・URLを返す・画面の探す/未読。

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createIllustrationIndex } from '../src/index-scan.ts';
import { applyLinkTarget } from '../src/link-policy.js';
import { markdownPage, markdownTitle } from '../src/markdown.ts';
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
  entryKey,
  refsFor,
  siblingsOf,
  titleOf,
  escapeTarget,
  versionLabel,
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

test('docview new：箱と<名前>.htmlを作り（index.htmlは作らない）、id・dir・urlを返す。題と関係は標準のHTMLで書く', async () => {
  const { engineering, env } = workspace();
  const { code, out } = await cli(env, 'new', '--title', 'A & <B>', '--page', '2-no-index', '--ref', 'item:518', '--ref', 'ABC-1', '--json');
  assert.equal(code, 0);
  const result = JSON.parse(out);
  assert.match(result.id, /^[0-9a-hjkmnp-tv-z]{6}$/);
  assert.equal(result.dir, path.join(engineering, 'Reports', result.id));
  assert.equal(result.url, `http://localhost:41783/#${result.id}`);
  const html = readFileSync(path.join(result.dir, '2-no-index.html'), 'utf8');
  assert.equal(existsSync(path.join(result.dir, 'index.html')), false);
  assert.equal(result.file, '2-no-index.html');
  assert.match(html, /<title>A &amp; &lt;B&gt;<\/title>/);
  assert.match(html, /<meta name="docview:ref" content="item:518">/);
  assert.match(html, /<meta name="docview:ref" content="ABC-1">/);
});

test('同時に作ってもIDは重ならない（既にある箱は作り直す）', () => {
  const { engineering } = workspace();
  const queue = ['aaaaaa', 'aaaaaa', 'bbbbbb'];
  const next = () => queue.shift() as string;
  const first = createDoc({ engineeringRoot: engineering, title: '1', page: 'one', idSource: next });
  const second = createDoc({ engineeringRoot: engineering, title: '2', page: 'two', idSource: next });
  assert.deepEqual([first.id, second.id], ['aaaaaa', 'bbbbbb']);
  assert.match(readFileSync(path.join(first.dir, 'one.html'), 'utf8'), /<title>1<\/title>/);
});

test('docview resolve <id>：資料のURLを返す', async () => {
  const { env } = workspace();
  const made = JSON.parse((await cli(env, 'new', '--title', 't', '--page', 'spec', '--json')).out);
  const { code, out } = await cli(env, 'resolve', made.id);
  assert.equal(code, 0);
  // index.htmlの無い箱は、直下で更新が最新の1本
  assert.equal(JSON.parse(out).viewerUrl, `http://localhost:41783/#${made.id}/spec.html`);
  writeFileSync(path.join(made.dir, 'index.html'), '<title>表紙</title>');
  assert.equal(JSON.parse((await cli(env, 'resolve', made.id)).out).viewerUrl, `http://localhost:41783/#${made.id}`);
});

test('docview new：--pageが無いとエラーで名前を求め、箱も作らない。名前に/や先頭の.は使えない', async () => {
  const { engineering, env } = workspace();
  const missing = await cli(env, 'new', '--title', '題');
  assert.notEqual(missing.code, 0);
  for (const page of ['a/b', '.hidden', '  ']) {
    const bad = await cli(env, 'new', '--title', '題', '--page', page);
    assert.notEqual(bad.code, 0, page);
  }
  assert.equal(existsSync(path.join(engineering, 'Reports')), false);
  const ok = JSON.parse((await cli(env, 'new', '--title', '題', '--page', 'a-v2.html', '--json')).out);
  assert.equal(ok.file, 'a-v2.html');
});

test('index.htmlの無い箱：一覧に載り、関係（docview:ref）は各ページ自身のものがそのページに付き、#IDは更新が最新の1本を開く', async () => {
  const { engineering } = workspace();
  setNamespaces(NAMESPACES);
  const doc = createDoc({ engineeringRoot: engineering, title: '図', page: 'diagram', refs: ['item:664'] });
  const other = path.join(doc.dir, 'notes.md');
  writeFileSync(other, '# メモ\n');
  const second = path.join(doc.dir, 'diagram-v2.html');
  writeFileSync(second, '<title>図 v2</title><meta name="docview:ref" content="ABC-3">');
  utimesSync(path.join(doc.dir, 'diagram.html'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  utimesSync(other, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
  utimesSync(second, new Date('2026-01-03T00:00:00Z'), new Date('2026-01-03T00:00:00Z'));
  const index = createIllustrationIndex({ engineeringRoot: engineering });
  index.list();
  await index.settled();
  const entries = index.list().filter((entry) => entry.id === doc.id);
  assert.deepEqual(entries.map((entry) => entry.file).sort(), ['diagram-v2.html', 'diagram.html', 'notes.md']);
  const byFile = (file: string) => entries.find((entry) => entry.file === file);
  assert.deepEqual(byFile('diagram.html')?.refs, ['item:664']);
  assert.deepEqual(byFile('diagram-v2.html')?.refs, ['ABC-3']);
  assert.equal(byFile('notes.md')?.refs, undefined);
  assert.equal(byFile('diagram.html')?.boxTitle, undefined);
  // #ID（ページ名なし）：index.htmlが無ければ更新が最新の1本。index.htmlがあればこれまでどおりindex.html
  assert.equal(findEntry(entries, doc.id)?.file, 'diagram-v2.html');
  assert.equal(findEntry(entries, `${doc.id}/notes.md`)?.file, 'notes.md');
  assert.equal(findEntry(entries, 'zzzzzz'), null);
  const withIndex = [{ id: doc.id, file: 'index.html', mtime: 1, kind: 'doc' as const }, ...entries];
  assert.equal(findEntry(withIndex, doc.id)?.file, 'index.html');
  // ref：自分に無いページは、index.htmlが無ければ空
  assert.deepEqual(refsFor(entries, byFile('notes.md') as never), []);
});

test('一覧：資料の箱は直下の.html・.mdが1本ずつ、資料ごとの更新時刻・題・箱の題・関係で載る。サブフォルダと旧の箱は従来どおり', async () => {
  const { engineering } = workspace();
  setNamespaces(NAMESPACES);
  const doc = createDoc({ engineeringRoot: engineering, title: '箱の題', page: 'index', refs: ['item:518'] });
  const at = (file: string, iso: string) => {
    const time = new Date(iso);
    utimesSync(path.join(doc.dir, file), time, time);
    return time.getTime();
  };
  const indexTime = at('index.html', '2026-01-01T00:00:00Z');
  writeFileSync(path.join(doc.dir, 'second.html'), '<title>2本目</title>');
  const secondTime = at('second.html', '2026-03-01T00:00:00Z');
  writeFileSync(path.join(doc.dir, 'notes.md'), '前書き\n\n# 調べたこと\n\n本文');
  const notesTime = at('notes.md', '2026-02-01T00:00:00Z');
  writeFileSync(path.join(doc.dir, 'plain.md'), '見出しのないメモ');
  at('plain.md', '2026-02-15T00:00:00Z');
  writeFileSync(path.join(doc.dir, 'fig.png'), 'x');
  mkdirSync(path.join(doc.dir, 'parts'));
  writeFileSync(path.join(doc.dir, 'parts', 'part.html'), '<title>部品</title>');
  mkdirSync(path.join(engineering, 'Issues', 'ABC-7'), { recursive: true });
  writeFileSync(path.join(engineering, 'Issues', 'ABC-7', 'a.html'), '<title>旧の資料</title>');
  writeFileSync(path.join(engineering, 'Issues', 'ABC-7', 'n.md'), '# 旧のmd');
  mkdirSync(path.join(engineering, 'Issues', 'ABC-7', 'render'));
  writeFileSync(path.join(engineering, 'Issues', 'ABC-7', 'render', 'part.html'), '<p>部品</p>');

  const index = createIllustrationIndex({ engineeringRoot: engineering });
  index.list();
  await index.settled();
  const entries = index.list();
  const mine = entries.filter((entry) => entry.id === doc.id);
  // 資料ごとの更新時刻の新しい順。サブフォルダの中・画像は載らない
  assert.deepEqual(mine.map((entry) => [entry.file, entry.mtime]), [
    ['second.html', secondTime],
    ['plain.md', new Date('2026-02-15T00:00:00Z').getTime()],
    ['notes.md', notesTime],
    ['index.html', indexTime],
  ]);
  // 題：HTMLは<title>、.mdは最初の#見出し（無ければ題なし＝画面でファイル名）。箱の題・関係は全資料に付く
  assert.deepEqual(mine.map((entry) => entry.title), ['2本目', undefined, '調べたこと', '箱の題']);
  for (const entry of mine) {
    assert.equal(entry.kind, 'doc');
    assert.equal(entry.boxTitle, '箱の題');
    assert.deepEqual(entry.refs, ['item:518']);
  }
  // 旧の箱はHTMLだけ・サブフォルダなしのまま
  assert.deepEqual(entries.filter((entry) => entry.id === 'ABC-7').map((entry) => [entry.file, entry.title]), [['a.html', '旧の資料']]);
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

test('画面：資料の箱は資料1本が1行（更新順）で、#idと#id/ファイルで開け、未読は資料ごと。同じ箱の資料は新しい順', () => {
  const box = { kind: 'doc' as const, boxTitle: '箱の題', refs: ['item:630'] };
  const entries = [
    { id: 'k7m2qx', file: 'index.html', mtime: 1000, title: '箱の題', ...box },
    { id: 'k7m2qx', file: 'a.md', mtime: 3000, title: '調べたこと', ...box },
    { id: 'k7m2qx', file: 'b.html', mtime: 2000, ...box },
    { id: 'zz9zz9', file: 'index.html', mtime: 2500, title: '別の箱', kind: 'doc' as const, boxTitle: '別の箱' },
  ];
  const rows = boxesOf(entries);
  assert.deepEqual(rows.map((row) => [row.id, row.title, row.boxTitle]), [
    ['k7m2qx', '調べたこと', '箱の題'],
    ['zz9zz9', '別の箱', '別の箱'],
    ['k7m2qx', 'b.html', '箱の題'],
    ['k7m2qx', '箱の題', '箱の題'],
  ]);
  assert.deepEqual(siblingsOf(entries, entries[0]).map((doc) => doc.entry.file), ['a.md', 'b.html', 'index.html']);
  assert.deepEqual(siblingsOf(entries, { id: 'ABC-7', file: 'a.html', mtime: 1 }), []);
  assert.equal(hashFor(entries[0]), '#k7m2qx');
  assert.equal(hashFor(entries[1]), '#k7m2qx/a.md');
  assert.equal(findEntry(entries, 'k7m2qx'), entries[0]);
  assert.equal(findEntry(entries, 'k7m2qx/a.md'), entries[1]);
  // 札（関係する仕事）は箱の表紙のものを全資料に。自分に無いときも表紙から引く
  assert.deepEqual(refsFor(entries, { id: 'k7m2qx', file: 'c.md', mtime: 0, kind: 'doc' }), ['item:630']);
  // 未読は資料ごと
  const seen = { [entryKey(entries[0])]: 1000, [entryKey(entries[1])]: 3000 };
  assert.equal(isUnread(entries[0], seen, 0), false);
  assert.equal(isUnread(entries[2], seen, 0), true);
  // 探す：箱の題・ファイル名でも当たる
  assert.deepEqual(searchBoxes(rows, 'k7m2qx a.md').map((row) => row.box.title), ['調べたこと']);
  assert.equal(searchBoxes(rows, '箱の題').length, 3);
});

test('画面：版（末尾の-v2・頭の番号）は1つの資料にまとめ、一覧と同じ箱の資料には版の番号が最大のものだけを出す。前の版のURLは開ける', () => {
  const doc = (file: string, mtime: number) => ({ id: 'k7m2qx', file, mtime, kind: 'doc' as const });
  const entries = [
    // 更新時刻では決めない：古い版を後から直しても、最新はv10
    doc('s.html', 9000),
    doc('s-v7.html', 2000),
    doc('s-v7-v2.html', 3000),
    doc('s-v8.html', 4000),
    doc('s-v10.html', 5000),
    // 番号が同じ（頭の番号だけが違う）ときは、更新が新しいほう
    doc('7-spec.html', 100),
    doc('3-spec.html', 200),
    // 拡張子が違えば別の資料。取ると名前が空になるものは取らない
    doc('s.md', 50),
    doc('-v2.html', 40),
    doc('-v3.html', 30),
  ];
  const documents = siblingsOf(entries, entries[0]);
  assert.deepEqual(documents.map((item) => item.entry.file), ['s-v10.html', '3-spec.html', 's.md', '-v2.html', '-v3.html']);
  assert.deepEqual(documents[0].versions.map(versionLabel), ['v10', 'v8', 'v7-v2', 'v7', 'v1']);
  assert.deepEqual(documents[1].versions.map((entry) => entry.file), ['3-spec.html', '7-spec.html']);
  const rows = boxesOf(entries);
  assert.deepEqual(rows.map((row) => row.files[0].file).sort(), documents.map((item) => item.entry.file).sort());
  assert.equal(searchBoxes(rows, 's-v7').length, 0);
  assert.equal(findEntry(entries, 'k7m2qx/s-v7.html')?.file, 's-v7.html');
  // #IDの開き方は変えない（index.htmlが無ければ更新が最新の1本）
  assert.equal(findEntry(entries, 'k7m2qx')?.file, 's.html');
  // 別の箱の同じ名前はまとめない
  assert.equal(boxesOf([doc('a.html', 1), { ...doc('a-v2.html', 2), id: 'zz9zz9' }]).length, 2);
});

test('.md：読める形のHTMLに変換して配れ、題は最初の#見出し（コードの囲みの中は除く）', () => {
  const { engineering } = workspace();
  setNamespaces(NAMESPACES);
  const doc = createDoc({ engineeringRoot: engineering, title: 't', page: 'index' });
  writeFileSync(path.join(doc.dir, 'n.md'), '# 題\n');
  const served = resolveServedFile({ engineeringRoot: engineering, id: doc.id, relativeFile: 'n.md' });
  assert.equal(served.extension, '.md');
  assert.equal(markdownTitle('```\n# コード\n```\n\n## 小\n# 本当の題 #\n'), '本当の題');
  assert.equal(markdownTitle('見出しなし'), undefined);
  const page = markdownPage('# 題 & "x"\n\n- 一\n- 二\n\n| a | b |\n|---|---|\n| 1 | 2 |\n', 'n');
  assert.match(page, /<title>題 &amp; &quot;x&quot;<\/title>/);
  assert.match(page, /<h1>題 &amp; &quot;x&quot;<\/h1>/);
  assert.match(page, /<li>一<\/li>/);
  assert.match(page, /<table>/);
  assert.match(markdownPage('見出しなし', 'n'), /<title>n<\/title>/);
});

test('リンク：外部のHTTP・HTTPSを新しいタブで開き、内部リンクの開き方は変えない', () => {
  const origin = 'https://viewer.example.com';
  const base = `${origin}/aaaaaa/index.html`;
  function linkWith(href: string, target: string, rel: string) {
    const attrs = new Map([['href', href], ['target', target], ['rel', rel]]);
    const link = {
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => attrs.set(name, value),
      removeAttribute: (name: string) => attrs.delete(name),
    };
    return { attrs, link };
  }
  for (const href of ['http://viewer.example.com', 'https://other.example.com/page', '//other.example.com']) {
    const { attrs, link } = linkWith(href, '_self', 'nofollow opener');
    applyLinkTarget(link, base, origin);
    assert.equal(attrs.get('href'), href);
    assert.equal(attrs.get('target'), '_blank');
    assert.equal(attrs.get('rel'), 'nofollow noopener noreferrer');

    attrs.set('href', 'other.html');
    applyLinkTarget(link, base, origin);
    assert.equal(attrs.get('target'), '_self');
    assert.equal(attrs.get('rel'), 'nofollow opener');
  }
  for (const href of ['#aaaaaa', '#aaaaaa/page.md', '/#aaaaaa', 'other.html', `${origin}/#aaaaaa`, 'mailto:team@example.com', 'https://[']) {
    const { attrs, link } = linkWith(href, '_self', 'nofollow');
    applyLinkTarget(link, base, origin);
    assert.deepEqual(Object.fromEntries(attrs), { href, target: '_self', rel: 'nofollow' });
  }
});

test('旧のDocsだけの根では、Docsに作り、Docsの箱も一覧と解決に載る。Reportsができたら、そちらに作る', async () => {
  const { engineering, env } = workspace();
  mkdirSync(path.join(engineering, 'Docs', 'aaaaaa'), { recursive: true });
  writeFileSync(path.join(engineering, 'Docs', 'aaaaaa', 'index.html'), '<title>旧名の資料</title>');
  const before = JSON.parse((await cli(env, 'new', '--title', 'a', '--page', 'a', '--json')).out);
  assert.equal(before.dir, path.join(engineering, 'Docs', before.id));
  assert.equal(JSON.parse((await cli(env, 'resolve', 'aaaaaa')).out).viewerUrl, 'http://localhost:41783/#aaaaaa');

  mkdirSync(path.join(engineering, 'Reports', 'aaaaaa'), { recursive: true });
  writeFileSync(path.join(engineering, 'Reports', 'aaaaaa', 'index.html'), '<title>新名の資料</title>');
  const after = JSON.parse((await cli(env, 'new', '--title', 'b', '--page', 'b', '--json')).out);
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

test('画面：Escは開いているものを1回で閉じる（一覧→同じ箱の資料→iの窓の順に1つずつ）', () => {
  assert.equal(escapeTarget({ palette: true, siblings: false, info: false }), 'palette');
  assert.equal(escapeTarget({ palette: false, siblings: true, info: false }), 'siblings');
  assert.equal(escapeTarget({ palette: false, siblings: false, info: true }), 'info');
  assert.equal(escapeTarget({ palette: true, siblings: true, info: true }), 'palette');
  assert.equal(escapeTarget({ palette: false, siblings: false, info: false }), null);
});

test('題・refsのcache：書いて読み直すと読み直さず、更新時刻が変わると読み直し、壊れたfileは無視する', async () => {
  const { engineering } = workspace();
  setNamespaces(NAMESPACES);
  const box = path.join(engineering, 'Reports', 'cache1');
  mkdirSync(box, { recursive: true });
  const page = path.join(box, 'a.html');
  writeFileSync(page, '<title>AAAA</title>');
  const stamp = new Date('2026-01-01T00:00:00Z');
  utimesSync(page, stamp, stamp);
  const cacheFile = path.join(engineering, '..', 'state', 'head-cache.json');

  const first = createIllustrationIndex({ engineeringRoot: engineering, cacheFile });
  first.list();
  await first.settled();
  assert.ok(existsSync(cacheFile));

  // 同じ更新時刻・大きさで中身だけ変える：読み直さないので題は前のまま
  writeFileSync(page, '<title>BBBB</title>');
  utimesSync(page, stamp, stamp);
  const second = createIllustrationIndex({ engineeringRoot: engineering, cacheFile });
  assert.equal(second.list().find((entry) => entry.id === 'cache1')?.title, 'AAAA');

  // 更新時刻が変われば読み直す
  const later = new Date('2026-01-02T00:00:00Z');
  utimesSync(page, later, later);
  const third = createIllustrationIndex({ engineeringRoot: engineering, cacheFile });
  third.list();
  await third.settled();
  assert.equal(third.list().find((entry) => entry.id === 'cache1')?.title, 'BBBB');

  // 壊れたfile・版違いは捨てて空から始める（エラーにしない）
  for (const broken of ['{not json', JSON.stringify({ version: 999, files: {} })]) {
    writeFileSync(cacheFile, broken);
    const fresh = createIllustrationIndex({ engineeringRoot: engineering, cacheFile });
    fresh.list();
    await fresh.settled();
    assert.equal(fresh.list().find((entry) => entry.id === 'cache1')?.title, 'BBBB');
  }
});
