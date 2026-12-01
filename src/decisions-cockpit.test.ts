import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  buildCockpit,
  cleanLabel,
  embedJson,
  htmlTitle,
  type Item,
  issueNumberOf,
  linkFromUrl,
  linkTitle,
  parseDecisionBlock,
  render,
  situationLines,
  splitSentences,
  splitViewerPath,
} from './decisions-cockpit.ts';

const item = (over: Partial<Item> = {}): Item => ({
  number: 175,
  owner: { name: 'Sapilio' },
  title: 'SOL-2206 探す・一覧ページを統一',
  status: 'needs_you',
  question: {
    gist: '探すのタイル（PR #2096。CI緑）を実装。見る場所：（http://localhost:41783/#SOL-2206/a.html）。違い2点を決めてほしい。',
    decisions: [
      {
        question: '合わせてよいですか？',
        replies: [
          { label: '合わせる（推奨）', recommended: true },
          { label: '合わせない', recommended: false },
        ],
      },
    ],
  },
  ...over,
});

test('issue番号は、題の先頭 → 現在の作業の題 → 説明の順で決める', () => {
  assert.equal(issueNumberOf(item()), 2206);
  const noNo = item({
    title: 'Threadsの文言',
    description: '過去の直し SOL-602・639',
    links: [{ kind: 'dispatch', title: 'SOL-2202（Linear）。直す' }],
  });
  assert.equal(issueNumberOf(noNo), 2202);
});

test('文は括弧の中の「。」で切らず、URLだけを指す文は落とす', () => {
  assert.deepEqual(splitSentences('A（x。y）です。B。'), ['A（x。y）です。', 'B。']);
  const { lines } = situationLines(item());
  assert.deepEqual(lines, ['探すのタイル（PR #2096。CI緑）を実装。', '違い2点を決めてほしい。']);
});

test('推奨の印は選択肢の名前から外し、足りない情報は未記入で出す', () => {
  assert.equal(cleanLabel('合わせる（推奨）'), '合わせる');
  assert.equal(cleanLabel('待つ (recommended)'), '待つ');
  const data = buildCockpit([{ item: item(), events: [] }], new Map(), 0, false);
  const card = data.decisions[0] as {
    opts: { n: string; f: string[][]; recommended: boolean }[];
    cost0: string;
  };
  assert.equal(card.cost0, '未記入');
  assert.deepEqual(
    card.opts[0]?.f.map((f) => f[1]),
    ['未記入', '未記入', '未記入'],
  );
  assert.equal(card.opts[0]?.recommended, true);
  assert.equal(data.projects[0]?.n, 'Sapilio');
});

test('viewerのURLはviewerの相対リンクに、PRはPR番号にする', () => {
  assert.deepEqual(linkFromUrl('https://viewer.example.com/#SOL-2208/cover4-compare.html'), {
    label: 'SOL-2208/cover4-compare.html',
    href: '/#SOL-2208/cover4-compare.html',
    viewer: true,
    path: 'SOL-2208/cover4-compare.html',
  });
  assert.equal(linkFromUrl('https://github.com/example/product/pull/2103')?.label, 'PR #2103');
});

test('JSONは<script>を閉じない形で埋め込む', () => {
  assert.throws(() => render('<script></script>', buildCockpit([], new Map(), 0, true)));
  assert.ok(!embedJson({ a: '</script>' }).includes('</script>'));
});

const BLOCK = `PRをmergeしてよいですか？

決めないと: 公開が1週間遅れる
状況: 書影を作り直す。
4案を比べた。
選択肢:
1 | 絞る | 2案だけ残す | 費用: 0円 | 期間: 1日 | リスク: 低
2 | 全部残す | 費用: 3万円 | 期間: 5日
推奨: 1 | 早くて安い
資料: 比較 | https://viewer.example.com/#SOL-2208/cover4-compare.html
資料: PR | https://github.com/example/product/pull/2103
`;

test('書式のブロックを読む。書式が無ければnull、壊れていれば投げる', () => {
  const block = parseDecisionBlock(BLOCK);
  assert.equal(block?.cost0, '公開が1週間遅れる');
  assert.deepEqual(block?.situation, ['書影を作り直す。', '4案を比べた。']);
  assert.equal(block?.options[0]?.d, '2案だけ残す');
  assert.deepEqual(block?.options[1]?.f, { 費用: '3万円', 期間: '5日' });
  assert.deepEqual(block?.rec, { k: 0, why: '早くて安い' });
  assert.equal(block?.links.length, 2);
  assert.equal(parseDecisionBlock('ただの文章です。\n\n- はい\n- いいえ'), null);
  assert.throws(() => parseDecisionBlock('選択肢:\n1 | 一つだけ'));
  assert.throws(() => parseDecisionBlock('選択肢:\n1 | a\n2 | b\n推奨: 3 | x'));
  assert.throws(() => parseDecisionBlock('選択肢:\n1 | a\n3 | b'));
});

const withBlock = (text: string) => ({
  item: item({
    question: {
      gist: 'g',
      decisions: [
        {
          question: 'どうしますか？',
          replies: [
            { label: '絞る', recommended: false },
            { label: '全部残す', recommended: false },
          ],
        },
      ],
    },
  }),
  events: [{ id: 'e1', kind: 'commented', at: 1, data: { text, ask: {} } }],
});

test('書式があれば未記入を出さず、持ち主botで分け、Waitingは出さない', () => {
  const warnings: string[] = [];
  const waiting = {
    ...withBlock(BLOCK),
    item: { ...withBlock(BLOCK).item, number: 9, status: 'waiting' },
  };
  const data = buildCockpit([withBlock(BLOCK), waiting], new Map(), 0, true, (m) =>
    warnings.push(m),
  );
  assert.equal(data.decisions.length, 1);
  const card = data.decisions[0] as {
    cost0: string;
    ctx: string[];
    opts: { n: string; rec: string; recommended: boolean; f: string[][] }[];
  };
  assert.equal(card.cost0, '公開が1週間遅れる');
  assert.deepEqual(card.ctx, ['書影を作り直す。', '4案を比べた。']);
  assert.equal(card.opts[0]?.rec, '早くて安い');
  assert.deepEqual(
    card.opts[0]?.f.map((f) => f[1]),
    ['0円', '1日', '低'],
  );
  assert.deepEqual(
    card.opts[1]?.f.map((f) => f[1]),
    ['3万円', '5日', '未記入'],
  );
  assert.deepEqual(warnings, []);
  assert.equal(data.projects.length, 1);
});

test('書式が壊れていれば画面は未記入にフォールバックし、標準エラー向けに警告する', () => {
  const warnings: string[] = [];
  const data = buildCockpit(
    [withBlock('選択肢:\n1 | 絞る\n推奨: 9 | x')],
    new Map(),
    0,
    true,
    (m) => warnings.push(m),
  );
  const card = data.decisions[0] as { cost0: string; opts: { n: string }[] };
  assert.equal(card.cost0, '未記入');
  assert.deepEqual(
    card.opts.map((o) => o.n),
    ['絞る', '全部残す'],
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] as string, /item 175/);
});

test('資料の表示名は、書式の表示名 → HTMLの<title> → 「SOL-N の資料」で付け、URLは出さない', () => {
  const viewer = linkFromUrl('http://localhost:41783/#SOL-2208/cover4-compare.html#3');
  assert.ok(viewer);
  const titles = (p: string) => (p === 'SOL-2208/cover4-compare.html' ? '4案の比較' : undefined);
  assert.equal(linkTitle(viewer, '書式の名前', titles), '書式の名前');
  assert.equal(linkTitle(viewer, undefined, titles), '4案の比較');
  assert.equal(
    linkTitle(viewer, undefined, () => undefined),
    'SOL-2208 の資料',
  );
  const pr = linkFromUrl('https://github.com/example/product/pull/2103');
  assert.equal(pr && linkTitle(pr, undefined, titles), 'PR #2103');
  const ext = linkFromUrl('https://example.com/a/b?x=1');
  assert.equal(ext && linkTitle(ext, undefined, titles), '外部ページ（example.com）');
  assert.deepEqual(splitViewerPath('P-SOL-15/a/b.html#2'), { id: 'P-SOL-15', file: 'a/b.html' });
  assert.equal(htmlTitle('<head><TITLE>\n 決める &amp; 見る </TITLE>'), '決める & 見る');
  assert.equal(htmlTitle('<p>no title</p>'), undefined);
});

test('カードの資料リンクに、題が付く（書式なしのURLも）', () => {
  const data = buildCockpit(
    [withBlock(`${BLOCK}\n資料: | https://viewer.example.com/#SOL-2206/x.html\n`)],
    new Map(),
    0,
    true,
    () => {},
    (p) => (p === 'SOL-2206/x.html' ? 'Xの比較' : undefined),
  );
  const card = data.decisions[0] as { detail: { links: { label: string }[] } };
  assert.deepEqual(
    card.detail.links.map((l) => l.label),
    ['比較', 'PR', 'Xの比較'],
  );
});

test('画面の名前はAgent Cockpitで、faviconは外部ファイルなしのデータURI（青を使わない）', () => {
  const html = render(
    readFileSync(new URL('./decisions-cockpit.html', import.meta.url), 'utf8'),
    buildCockpit([], new Map(), 0, true),
  );
  assert.match(html, /<title>Agent Cockpit<\/title>/);
  assert.match(html, /<b>Agent Cockpit<\/b>/);
  const icon = /<link rel="icon" type="image\/svg\+xml" href="(data:image\/svg\+xml,[^"]+)"/.exec(
    html,
  );
  assert.ok(icon, 'favicon（データURI）がある');
  const svg = decodeURIComponent((icon?.[1] ?? '').replace('data:image/svg+xml,', ''));
  assert.match(svg, /<svg /);
  assert.doesNotMatch(svg, /https?:\/\/(?!www\.w3\.org)/);
  // 青（b > r かつ b > g が目立つ色）を使わない
  for (const [, hex] of svg.matchAll(/#([0-9a-f]{6})/gi)) {
    const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt((hex as string).slice(i, i + 2), 16));
    assert.ok(
      !((b as number) > (r as number) + 30 && (b as number) > (g as number) + 30),
      `青: #${hex}`,
    );
  }
});

test('画像・工数は任意の行で、選択肢ごとに付く。無ければ付かず、壊れていれば投げる', () => {
  const withExtras = parseDecisionBlock(
    `${BLOCK}画像: 1 | /SOL-2208/cover/a.jpg\n画像: 2 | /data/issues/SOL-2208/b.png\n工数: 1 | 19\n工数: 2 | 17.5\n`,
  );
  assert.equal(withExtras?.options[0]?.img, '/SOL-2208/cover/a.jpg');
  assert.equal(withExtras?.options[1]?.img, '/data/issues/SOL-2208/b.png');
  assert.equal(withExtras?.options[0]?.effort, 19);
  assert.equal(withExtras?.options[1]?.effort, 17.5);
  const plain = parseDecisionBlock(BLOCK);
  assert.equal(plain?.options[0]?.img, undefined);
  assert.equal(plain?.options[0]?.effort, undefined);
  assert.throws(() => parseDecisionBlock(`${BLOCK}画像: 3 | /SOL-1/a.jpg\n`));
  assert.throws(() => parseDecisionBlock(`${BLOCK}画像: 1 | https://example.com/a.jpg\n`));
  assert.throws(() => parseDecisionBlock(`${BLOCK}工数: 1 | たくさん\n`));
});

test('画像・工数はカードの選択肢に載り、無い選択肢には載らない', () => {
  const data = buildCockpit(
    [withBlock(`${BLOCK}画像: 1 | /SOL-2208/a.jpg\n工数: 1 | 3\n`)],
    new Map(),
    0,
    true,
    () => {},
  );
  const card = data.decisions[0] as { opts: { img?: string; effort?: number }[] };
  assert.equal(card.opts[0]?.img, '/SOL-2208/a.jpg');
  assert.equal(card.opts[0]?.effort, 3);
  assert.ok(!('img' in (card.opts[1] ?? {})));
  assert.ok(!('effort' in (card.opts[1] ?? {})));
});

test('画面は、選ぶだけでは決まらず、確認の帯で決め、取り消しと次の件へが残る（デザインカンプ）', () => {
  const html = readFileSync(new URL('./decisions-cockpit.html', import.meta.url), 'utf8');
  // 選択肢を押すと選ぶだけ（S.selを変えるだけ。S.doneを変えるのはdecide()だけ）
  assert.match(
    html,
    /\.opt'\)\.forEach\(el=>el\.onclick=\(\)=>\{if\(!isDone\(d\)\)\{S\.sel\[d\.id\]=\+el\.dataset\.k;draw/,
  );
  assert.match(html, /id="ok"[^>]*>この案で決める/);
  assert.match(html, /id="undo">取り消す/);
  assert.match(html, /id="next">次の件へ/);
  assert.match(html, /\$\{d\.item\} は \$\{d\.opts\[k\]\.n\} で/);
});

test('画面の色は意味にだけ使い、青を使わない。工数・リスクの棒と画像は、あるときだけ出す', () => {
  const html = readFileSync(new URL('./decisions-cockpit.html', import.meta.url), 'utf8');
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? '';
  for (const [, hex] of style.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const full =
      (hex as string).length === 3
        ? [...(hex as string)].map((c) => c + c).join('')
        : (hex as string);
    const [r, g, b] = [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
    assert.ok(
      !((b as number) > (r as number) + 30 && (b as number) > (g as number) + 30),
      `青: #${hex}`,
    );
  }
  // 橙（#c2570c）は、アプリの印だけ
  assert.equal((style.match(/#c2570c/gi) ?? []).length, 1);
  // 画像枠は画像があるとき、工数の棒は工数があるとき、リスクの棒は低/中/高と読めるときだけ
  assert.match(html, /!bin&&o\.img\?`<div class="img">/);
  assert.match(html, /o\.effort!==undefined&&max>0\?`<span>工数<\/span>/);
  assert.match(html, /\/\^\(低\|中\|高\)\//);
});
