import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listDecisionFiles } from './cockpit-folder.ts';
import {
  compareSeen,
  contentFingerprint,
  groupByOwner,
  itemLabel,
  parseDecision,
  planNotices,
  resolveSource,
  seenSnapshot,
  signatureOf,
  tabIconHref,
  tabIconSvg,
  tabTitle,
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
  assert.equal(card.options[1]?.desc, undefined, '足りない項目は補わない');
  // 旧いJSONの費用・期間・工数は、入っていても壊れず、カードに載せない
  for (const key of ['cost', 'time', 'effort']) assert.equal(key in (card.options[0] ?? {}), false);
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

test('カードの表示と区別は、bot名とitem番号の組（bot×item）で行う', () => {
  const sns = parseDecision(
    JSON.stringify({ ...valid(), item: 232, owner: 'sapilio-sns' }),
    'sapilio-sns-232.json',
  );
  const product = parseDecision(
    JSON.stringify({ ...valid(), item: 232, owner: 'sapilio-product' }),
    'sapilio-product-232.json',
  );
  assert.ok(sns.ok && product.ok);
  if (!sns.ok || !product.ok) return;
  assert.equal(itemLabel(sns.card), 'sapilio-sns #232');
  assert.equal(itemLabel(product.card), 'sapilio-product #232');
  // item番号が同じでも、idも表示も別（idはfile名＝<bot>-<item>）
  assert.notEqual(sns.card.id, product.card.id);
  assert.notEqual(itemLabel(sns.card), itemLabel(product.card));
  // 同じ番号のカードが別のbotに居ても、まとまりは重ならない（並びは、待ちの長さ→番号→idで決まる）
  const groups = groupByOwner([sns.card, product.card]);
  assert.deepEqual(
    groups.map((g) => [g.owner, g.cards.map((c) => c.id)]),
    [
      ['sapilio-product', ['sapilio-product-232']],
      ['sapilio-sns', ['sapilio-sns-232']],
    ],
  );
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

const cardOf = (mutate: (value: ReturnType<typeof valid>) => void = () => {}) => {
  const value = valid();
  mutate(value);
  const result = parse(value);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('invalid');
  return result.card;
};

test('内容の指紋：問い・選択肢・推奨・資料の一覧が変われば変わり、状況の文や待ち始めでは変わらない', () => {
  const base = contentFingerprint(cardOf());
  assert.equal(contentFingerprint(cardOf()), base, '同じ内容は同じ指紋');
  const changes: [string, (v: ReturnType<typeof valid>) => void][] = [
    ['問い', (v) => (v.ask = '別の問い')],
    ['選択肢の名前', (v) => (v.options[0]!.name = '別の案')],
    ['選択肢の良い点', (v) => (v.options[0]!.pros = ['別の点'])],
    ['推奨の番号', (v) => (v.recommend = { option: 2, why: '見ながら決められる' })],
    ['推奨の理由', (v) => (v.recommend = { option: 1, why: '別の理由' })],
    ['資料の足し引き', (v) => v.see.pop()],
    ['資料のサムネイル', (v) => (v.see[0]!.image = '/SOL-2209/other.jpg')],
  ];
  for (const [name, mutate] of changes) {
    assert.notEqual(contentFingerprint(cardOf(mutate)), base, `${name}が変わると変わる`);
  }
  assert.equal(contentFingerprint(cardOf((v) => (v.context = ['別の状況']))), base);
  assert.equal(contentFingerprint(cardOf((v) => (v.since = '2026-11-01T00:00:00Z'))), base);
});

test('最後に見た記録との比較：内容の変化と、資料のfileの更新時刻の変化を分けて返す', () => {
  const card = cardOf();
  const seen = seenSnapshot(card, { '/SOL-2209/mock.html': 100, '/SOL-2209/ev.jpg': 200 });
  assert.equal(compareSeen(seen, seen), null, '変化なし');
  assert.equal(compareSeen(undefined, seen), null, '記録が無ければ知らせない');

  const assetsChanged = seenSnapshot(card, { '/SOL-2209/mock.html': 150, '/SOL-2209/ev.jpg': 200 });
  assert.deepEqual(compareSeen(seen, assetsChanged), {
    content: false,
    assets: ['/SOL-2209/mock.html'],
  });

  const contentChanged = seenSnapshot(
    cardOf((v) => (v.ask = '別の問い')),
    {
      '/SOL-2209/mock.html': 100,
      '/SOL-2209/ev.jpg': 200,
    },
  );
  assert.deepEqual(compareSeen(seen, contentChanged), { content: true, assets: [] });

  // 資料の足し引きは内容の変化で数え、資料の変化には数えない。fileが現れた（null→時刻）は資料の変化
  const added = seenSnapshot(card, {
    '/SOL-2209/mock.html': 100,
    '/SOL-2209/ev.jpg': 200,
    '/SOL-1/new.html': 5,
  });
  assert.equal(compareSeen(seen, added), null);
  const missing = seenSnapshot(card, { '/SOL-2209/mock.html': null, '/SOL-2209/ev.jpg': 200 });
  const appeared = seenSnapshot(card, { '/SOL-2209/mock.html': 300, '/SOL-2209/ev.jpg': 200 });
  assert.deepEqual(compareSeen(missing, appeared), {
    content: false,
    assets: ['/SOL-2209/mock.html'],
  });
  // 資料の一覧がまだ無かった（null）間は、資料の変化を判定しない
  assert.equal(compareSeen(seenSnapshot(card, null), assetsChanged), null);
});

test('タブの題名：判断待ちと更新ありの件数を前に付け、0件で元に戻る', () => {
  assert.equal(tabTitle({ waiting: 0, updated: 0 }), 'Agent Cockpit');
  assert.equal(tabTitle({ waiting: 0, updated: 2 }), '(更新2) Agent Cockpit');
  assert.equal(tabTitle({ waiting: 4, updated: 0 }), '(判断4) Agent Cockpit');
  assert.equal(tabTitle({ waiting: 4, updated: 2 }), '(判断4・更新2) Agent Cockpit');
});

test('タブのアイコン：更新ありのときだけ橙の点が付く', () => {
  assert.doesNotMatch(tabIconSvg(false), /<circle cx="24.5"/);
  assert.match(tabIconSvg(true), /<circle cx="24.5" cy="7.5" r="6.5" fill="#f0a458"/);
  assert.ok(tabIconHref(true).startsWith('data:image/svg+xml,%3Csvg'));
  assert.notEqual(tabIconHref(true), tabIconHref(false));
});

test('通知：裏のタブで、許可済みで、新しい更新のカードだけ、tag付きで1つずつ出す', () => {
  const a = { id: 'a-1', key: 'k1', title: '質問A', body: 'カードの内容' };
  const b = { id: 'b-2', key: 'k2', title: '質問B', body: '資料：x' };
  const items = [a, b];
  const env = { hidden: true, granted: true, first: false };
  const r = planNotices(items, {}, env);
  assert.deepEqual(
    r.fire.map((f) => [f.title, f.body, f.tag]),
    [
      ['質問A', 'カードの内容', 'cockpit-a-1'],
      ['質問B', '資料：x', 'cockpit-b-2'],
    ],
  );
  // 同じ更新は、もう一度出さない。さらに変わったカードだけ出す
  const again = planNotices([a, { ...b, key: 'k3' }], r.notified, env);
  assert.deepEqual(
    again.fire.map((f) => f.id),
    ['b-2'],
  );
  // 既読になった（更新が無い）カードは記録から消え、次の更新でまた出る
  const gone = planNotices([], again.notified, env);
  assert.deepEqual(gone.notified, {});
  assert.equal(planNotices(items, gone.notified, env).fire.length, 2);
});

test('通知：表のタブ・未許可・最初の読み込みでは出さず、扱い済みにする', () => {
  const items = [{ id: 'a-1', key: 'k1', title: 'Q', body: 'b' }];
  for (const env of [
    { hidden: false, granted: true, first: false },
    { hidden: true, granted: false, first: false },
    { hidden: true, granted: true, first: true },
  ]) {
    const r = planNotices(items, {}, env);
    assert.equal(r.fire.length, 0);
    assert.deepEqual(r.notified, { 'a-1': 'k1' });
    // 扱い済みなので、あとで裏に回っても古い更新は出ない
    assert.equal(
      planNotices(items, r.notified, { hidden: true, granted: true, first: false }).fire.length,
      0,
    );
  }
});
