import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { assetUrlsOf, createAssetScanner } from './cockpit-assets.ts';

const decision = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    item: 5,
    owner: 'Sapilio',
    ask: '決めますか？',
    see: [
      { name: 'モック', src: '/SOL-7/mock.html', image: '/SOL-7/thumb.png' },
      { name: '図', src: 'assets/diagram.svg' },
    ],
    options: [{ name: 'a', image: '/SOL-7/opt.png' }, { name: 'b' }],
    ...extra,
  });

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-assets-'));
  const decisions = path.join(root, 'Projects', 'P-SOL-15', 'decisions');
  mkdirSync(decisions, { recursive: true });
  mkdirSync(path.join(root, 'Issues', 'SOL-7'), { recursive: true });
  mkdirSync(path.join(root, 'Projects', 'P-SOL-15', 'assets'), { recursive: true });
  return { root, decisions, issue: path.join(root, 'Issues', 'SOL-7') };
}

test('カードが指す資料のURLを、see・サムネイル・選択肢の画像から重複なく集める', () => {
  assert.deepEqual(assetUrlsOf(decision(), 'a.json').sort(), [
    '/P-SOL-15/assets/diagram.svg',
    '/SOL-7/mock.html',
    '/SOL-7/opt.png',
    '/SOL-7/thumb.png',
  ]);
  assert.deepEqual(assetUrlsOf('{壊れている', 'a.json'), [], '読めないカードは資料なし');
});

test('資料のfileの更新時刻を返し、更新・追加・削除が次の走査に反映される', (t) => {
  const { root, decisions, issue } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(decisions, 'a-1.json'), decision());
  writeFileSync(path.join(decisions, 'broken.json'), '{');
  writeFileSync(path.join(issue, 'mock.html'), '<p>1</p>');
  utimesSync(path.join(issue, 'mock.html'), 1000, 1000);
  const scanner = createAssetScanner({ engineeringRoot: root });

  const first = scanner.scan();
  assert.equal(first['a-1.json']?.['/SOL-7/mock.html'], 1_000_000);
  assert.equal(first['a-1.json']?.['/SOL-7/thumb.png'], null, 'まだ無いfileはnull');
  assert.deepEqual(first['broken.json'], {});

  utimesSync(path.join(issue, 'mock.html'), 2000, 2000);
  writeFileSync(path.join(issue, 'thumb.png'), 'x');
  const second = scanner.scan();
  assert.equal(second['a-1.json']?.['/SOL-7/mock.html'], 2_000_000, '資料の更新');
  assert.equal(typeof second['a-1.json']?.['/SOL-7/thumb.png'], 'number', '資料の出現');

  // カードのJSONが変わった（資料の一覧が変わった）ら、読み直す
  writeFileSync(
    path.join(decisions, 'a-1.json'),
    decision({ see: [], options: [{ name: 'a' }, { name: 'b' }] }),
  );
  assert.deepEqual(scanner.scan()['a-1.json'], {});
  rmSync(path.join(decisions, 'a-1.json'));
  assert.equal('a-1.json' in scanner.scan(), false, '消えたカードは載らない');
});

test('置き場の外・symlinkを指す資料は、更新時刻を返さない', (t) => {
  const { root, decisions, issue } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outside = path.join(root, 'secret.html');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, path.join(issue, 'mock.html'));
  writeFileSync(path.join(decisions, 'a-1.json'), decision());
  const scanner = createAssetScanner({ engineeringRoot: root });
  assert.equal(scanner.scan()['a-1.json']?.['/SOL-7/mock.html'], null);
});

test('置き場が無ければ空', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-assets-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(createAssetScanner({ engineeringRoot: root }).scan(), {});
});

test('説明・資料のカード（notes/）の資料も走査する（キーはnotes/<file名>。画像も含む）', (t) => {
  const { root, issue } = workspace();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notes = path.join(root, 'Projects', 'P-SOL-15', 'notes');
  mkdirSync(notes);
  writeFileSync(path.join(issue, 'spec.html'), '<p>spec</p>');
  writeFileSync(path.join(issue, 'overview.png'), 'png');
  const body = JSON.stringify({
    item: 9,
    owner: 'a',
    title: '説明',
    points: ['要点'],
    image: '/SOL-7/overview.png',
    see: [{ name: '仕様', src: '/SOL-7/spec.html' }],
  });
  assert.deepEqual(assetUrlsOf(body, 'a-9.json', true).sort(), [
    '/SOL-7/overview.png',
    '/SOL-7/spec.html',
  ]);
  writeFileSync(path.join(notes, 'a-9.json'), body);
  const result = createAssetScanner({ engineeringRoot: root }).scan();
  assert.deepEqual(Object.keys(result['notes/a-9.json'] ?? {}).sort(), [
    '/SOL-7/overview.png',
    '/SOL-7/spec.html',
  ]);
  assert.equal(typeof result['notes/a-9.json']?.['/SOL-7/spec.html'], 'number');
});
