import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listDecisionFiles } from './cockpit-folder.ts';
import {
  groupByOwner,
  parseDecision,
  resolveSource,
  signatureOf,
  waitingLabel,
} from './cockpit-model.js';

const valid = () => ({
  item: 183,
  owner: 'Sapilio',
  issue: { no: 'SOL-2209', title: '仕組みの改善', url: 'https://linear.app/x/issue/SOL-2209' },
  ask: '実物をカードに載せますか？',
  context: ['状況です。'],
  ifUndecided: '手間が残ります。',
  since: '2026-12-01T01:00:00Z',
  see: [
    { name: 'モック', src: '/SOL-2209/mock.html', image: '/SOL-2209/ev.jpg', tag: 'モック' },
    { name: '図', src: 'assets/diagram.svg' },
  ],
  changes: ['カードに実物を載せる'],
  options: [
    {
      name: '載せる',
      desc: '押すと右に開く',
      cost: '小',
      time: '数日',
      risk: 'low',
      effort: 2,
      pros: ['見ながら決められる'],
      cons: ['画像の用意が要る'],
    },
    { name: '今のまま' },
  ],
  recommend: { option: 1, why: '見ながら決められる' },
  links: [{ label: 'モック', href: '/#SOL-2209/mock.html' }],
});
const parse = (value: unknown, name = 'sapilio-183.json') =>
  parseDecision(JSON.stringify(value), name);

test('正しいJSONはカードになり、参照するfileは種類と配信URLに直る', () => {
  const result = parse(valid());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const card = result.card;
  assert.equal(card.id, 'sapilio-183');
  assert.equal(card.options[0]?.name, '載せる');
  assert.equal(card.options[1]?.cost, undefined, '足りない項目は補わない');
  assert.deepEqual(card.see[0], {
    name: 'モック',
    kind: 'html',
    url: '/SOL-2209/mock.html',
    tag: 'モック',
    thumb: { kind: 'image', url: '/SOL-2209/ev.jpg' },
  });
  // SVGはそれ自身がサムネイル。assets/…は置き場の中のURLになる
  assert.deepEqual(card.see[1]?.thumb, { kind: 'svg', url: '/P-SOL-15/assets/diagram.svg' });
  assert.equal(card.since, Date.parse('2026-12-01T01:00:00Z'));
});

test('issueが無い件もカードになる', () => {
  const value = valid() as Record<string, unknown>;
  delete value.issue;
  const result = parse(value);
  assert.equal(result.ok && result.card.issue, undefined);
});

test('必須の項目が欠ける・型が違うfileは、理由つきで読めないものになる', () => {
  const cases: [string, (v: Record<string, unknown>) => void, RegExp][] = [
    ['問いが無い', (v) => delete v.ask, /ask/],
    ['itemが数字でない', (v) => (v.item = '183'), /item/],
    ['選択肢が1つ', (v) => (v.options = [{ name: 'a' }]), /options/],
    ['選択肢に名前が無い', (v) => (v.options = [{ name: 'a' }, {}]), /options\[1\]\.name/],
    ['推奨が範囲外', (v) => (v.recommend = { option: 3 }), /recommend\.option/],
    ['riskが違う', (v) => ((v.options as { risk?: string }[])[0]!.risk = '高'), /risk/],
    ['issue.noの形が違う', (v) => (v.issue = { no: '2209' }), /issue\.no/],
    ['日時が読めない', (v) => (v.since = 'きのう'), /since/],
    [
      'viewerのリンクがサブフォルダ',
      (v) => (v.links = [{ label: 'x', href: '/#SOL-2206/explore-prototype/discover.html' }]),
      /直接のURL/,
    ],
    [
      'linkがjavascript:',
      (v) => (v.links = [{ label: 'x', href: 'javascript:alert(1)' }]),
      /links\[0\]\.href/,
    ],
  ];
  for (const [name, mutate, message] of cases) {
    const value = valid() as Record<string, unknown>;
    mutate(value);
    const result = parse(value);
    assert.equal(result.ok, false, name);
    if (!result.ok) assert.match(result.error, message, name);
  }
  assert.equal(parseDecision('{壊れた', 'x.json').ok, false);
  assert.equal(parseDecision('[]', 'x.json').ok, false);
});

test('参照するfileは、置き場の中かviewerのパスの画像・SVG・HTMLだけ', () => {
  assert.deepEqual(resolveSource('assets/a.png'), { kind: 'image', url: '/P-SOL-15/assets/a.png' });
  assert.equal(resolveSource('/P-SOL-15/assets/a.html')?.kind, 'html');
  for (const bad of [
    'https://evil.example/a.html',
    '//evil.example/a.html',
    'assets/../../x.html',
    '/etc/passwd.png',
    'assets/a.js',
    'assets/a',
    'javascript:alert(1).html',
    '/data/pipeline/a.png',
    '',
    42,
  ]) {
    assert.equal(resolveSource(bad), null, String(bad));
  }
  // HTMLはカード・サムネイルの画像にできない
  const value = valid();
  value.options[0] = { ...value.options[0]!, image: 'assets/x.html' } as never;
  assert.equal(parse(value).ok, false);
});

test('資料リンクは、外部URL・直下のviewerリンク・直接URLだけ', () => {
  const links = (hrefs: string[]) => {
    const v = valid();
    v.links = hrefs.map((href) => ({ label: 'x', href }));
    return parse(v).ok;
  };
  assert.equal(
    links([
      'https://github.com/a/b/pull/1',
      '/#SOL-2209/mock.html',
      '/SOL-2206/explore-prototype/discover.html',
    ]),
    true,
  );
  assert.equal(links(['/#SOL-2206/explore-prototype/discover.html']), false);
  assert.equal(links(['/SOL-2206/../x.html']), false);
  assert.equal(links(['//evil.example/x']), false);
});

test('manifestの印は、名前・大きさ・更新時刻のどれが変わっても変わる', () => {
  const base = { files: [{ name: 'a.json', size: 1, mtimeMs: 10 }] };
  assert.equal(signatureOf(base), signatureOf({ files: [...base.files] }));
  assert.notEqual(
    signatureOf(base),
    signatureOf({ files: [{ name: 'a.json', size: 1, mtimeMs: 11 }] }),
  );
  assert.notEqual(
    signatureOf(base),
    signatureOf({ files: [{ name: 'a.json', size: 2, mtimeMs: 10 }] }),
  );
  assert.notEqual(
    signatureOf(base),
    signatureOf({ files: [{ name: 'b.json', size: 1, mtimeMs: 10 }] }),
  );
  assert.notEqual(signatureOf(base), signatureOf({ files: [] }));
});

test('決定待ちの長い順に並べ、ownerごとにまとめる', () => {
  const card = (item: number, owner: string, since?: number) => ({ item, owner, since }) as never;
  const groups = groupByOwner([
    card(3, 'b', 300),
    card(1, 'a', 100),
    card(2, 'b', 50),
    card(4, 'a'),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.owner, g.cards.map((c) => c.item)]),
    [
      ['b', [2, 3]],
      ['a', [1, 4]],
    ],
  );
  const now = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(waitingLabel(Date.parse('2026-12-03T01:00:00Z'), now), '今日から待ち');
  assert.equal(waitingLabel(Date.parse('2026-12-01T01:00:00Z'), now), '決定待ち 2日');
  assert.equal(waitingLabel(undefined, now), '');
});

test('置き場の一覧は、JSONだけを名前順に返し、隠しfile・symlink・無い置き場を除く', (t) => {
  const base = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.deepEqual(listDecisionFiles(path.join(base, 'Engineering')), []);
  const directory = path.join(base, 'Engineering', 'Projects', 'P-SOL-15', 'decisions');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'b-2.json'), '{}');
  writeFileSync(path.join(directory, 'a-1.json'), '{"x":1}');
  writeFileSync(path.join(directory, '.x.json'), '{}');
  writeFileSync(path.join(directory, 'note.md'), '');
  mkdirSync(path.join(directory, 'sub.json'));
  symlinkSync(path.join(directory, 'a-1.json'), path.join(directory, 'link.json'));
  const files = listDecisionFiles(path.join(base, 'Engineering'));
  assert.deepEqual(
    files.map((f) => f.name),
    ['a-1.json', 'b-2.json'],
  );
  assert.equal(files[0]?.size, 7);
});
