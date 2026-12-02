import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parseDecision, parseNote } from './cockpit-model.js';
import {
  buildDecisionFiles,
  buildNoteFile,
  classifyReference,
  type Item,
  type ItemEvent,
  parseDecisionBlock,
  parseNoteBlock,
  serialize,
  syncDirectory,
  writeNotes,
  viewerPathOf,
} from './cockpit-sync.ts';

const BLOCK = `決めてほしい要約。
決めないと: 実装に入れません。
状況: PR #1 は実装です。CIは緑です。
選択肢:
1 | 今すぐ merge する | 続けて切り替える | 費用: 追加なし | 期間: 即時 | リスク: 数分、古い画面になる
2 | 直す点を伝える | 指定する | 費用: 小 | 期間: 半日 | リスク: 止まる
推奨: 1 | 決めた方式で、CIが緑
画像: 1 | /SOL-2209/panel.png
資料: PR #1 | https://github.com/example/product/pull/1
資料: 仕様 | http://localhost:41783/SOL-2099/sub/spec.html
資料: 比較 | http://localhost:41783/#SOL-2206/decisions.html
工数: 2 | 1.5

問いです？
   - 今すぐ merge する（推奨） (recommended)
   - 直す点を伝える`;

const item = (over: Partial<Item> = {}): Item => ({
  number: 185,
  owner: { name: 'Sapilio' },
  title: 'SOL-2209 コックピットを作り直す',
  status: 'needs_you',
  question: {
    gist: '要約です。',
    decisions: [
      {
        question: '直しをmergeしてよいですか？',
        replies: [
          { label: '今すぐ merge する（推奨） (recommended)', recommended: true },
          { label: '直す点を伝える', recommended: false },
        ],
      },
    ],
  },
  ...over,
});
const events = (text?: string): ItemEvent[] => [
  {
    kind: 'status',
    data: { from: 'in_progress', to: 'needs_you' },
    at: Date.parse('2026-12-01T07:48:21Z'),
  },
  ...(text ? [{ kind: 'commented', data: { text, ask: {} }, at: 1 }] : []),
];

test('書式ブロックを読む', () => {
  const block = parseDecisionBlock(BLOCK);
  assert.equal(block?.options.length, 2);
  // 旧書式の費用・期間・工数は読み捨てる（書いても壊れず、desc・riskにも混ざらない）
  assert.deepEqual(block?.options[0], {
    name: '今すぐ merge する',
    desc: '続けて切り替える',
    risk: '数分、古い画面になる',
    image: '/SOL-2209/panel.png',
  });
  assert.deepEqual(Object.keys(block?.options[1] ?? {}).sort(), ['desc', 'name', 'risk']);
  assert.deepEqual(block?.rec, { option: 1, why: '決めた方式で、CIが緑' });
  assert.equal(parseDecisionBlock('ただの文章'), null);
  assert.throws(() => parseDecisionBlock('選択肢:\n1 | a'), /2つ以上/);
});

test('viewerのURLは、サブフォルダも開ける直接のパスになる', () => {
  assert.equal(
    viewerPathOf('http://localhost:41783/SOL-2099/sub/spec.html'),
    '/SOL-2099/sub/spec.html',
  );
  assert.equal(
    viewerPathOf('http://localhost:41783/#SOL-2206/decisions.html'),
    '/SOL-2206/decisions.html',
  );
  assert.equal(
    viewerPathOf('https://viewer.example.com/SOL-2049/a.html'),
    '/SOL-2049/a.html',
  );
  assert.equal(viewerPathOf('/#SOL-2206/decisions.html'), '/SOL-2206/decisions.html');
  assert.equal(viewerPathOf('https://github.com/a/b/pull/1'), null);
  assert.deepEqual(classifyReference('仕様', 'http://localhost:41783/SOL-2099/spec.html'), {
    see: { name: '仕様', src: '/SOL-2099/spec.html' },
  });
  assert.deepEqual(classifyReference('', 'https://github.com/example/product/pull/7').link, {
    label: 'PR #7',
    href: 'https://github.com/example/product/pull/7',
  });
  assert.deepEqual(classifyReference('x', 'javascript:alert(1)'), {});
});

test('書式つきのitemから、画面の検証を通るJSONを作る', () => {
  const result = buildDecisionFiles(item(), events(BLOCK), {
    number: 2209,
    title: '仕組みの改善',
    url: 'https://linear.app/x',
  });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.files.length, 1);
  const file = result.files[0]!;
  assert.equal(file.name, 'sapilio-185.json');
  assert.equal(parseDecision(serialize(file.json), file.name).ok, true);
  const json = file.json as {
    options: { image?: string; cons?: string[] }[];
    see: { src: string }[];
    links: { label: string }[];
    since: string;
    ifUndecided: string;
  };
  assert.equal(json.options[0]?.image, '/SOL-2209/panel.png');
  for (const o of json.options)
    assert.deepEqual(
      Object.keys(o).filter((k) => ['cost', 'time', 'effort'].includes(k)),
      [],
    );
  assert.deepEqual(json.options[0]?.cons, ['数分、古い画面になる']);
  assert.deepEqual(
    json.see.map((s) => s.src),
    ['/SOL-2099/sub/spec.html', '/SOL-2206/decisions.html'],
  );
  assert.deepEqual(
    json.links.map((l) => l.label),
    ['PR #1'],
  );
  assert.equal(json.since, '2026-12-01T07:48:21.000Z');
  assert.equal(json.ifUndecided, '実装に入れません。');
});

test('書式が無い・壊れたitemは、問いと選択肢の名前だけで作り、補わない', () => {
  const plain = buildDecisionFiles(item({ title: '再生の記録' }), events('ただの文章'), undefined);
  const file = plain.files[0]!;
  assert.equal(parseDecision(serialize(file.json), file.name).ok, true);
  const json = file.json as {
    options: { name: string }[];
    issue?: unknown;
    ifUndecided?: string;
  };
  assert.deepEqual(
    json.options.map((o) => o.name),
    ['今すぐ merge する', '直す点を伝える'],
  );
  assert.equal(json.issue, undefined);
  assert.equal(json.ifUndecided, undefined);

  // 選択肢の数が合わない書式は、警告して名前だけで作る
  const broken = item();
  broken.question!.decisions![0]!.replies.push({ label: '3つ目', recommended: false });
  const result = buildDecisionFiles(broken, events(BLOCK), undefined);
  assert.match(result.warnings[0] ?? '', /合いません/);
  assert.equal((result.files[0]!.json as { options: unknown[] }).options.length, 3);
});

test('置き場：書き、同じ内容は書き直さず、Needs youで無くなったJSONはdone/へ移す', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const built = buildDecisionFiles(item(), events(BLOCK), undefined).files;
  mkdirSync(path.join(dir, 'decisions'));
  writeFileSync(
    path.join(dir, 'decisions', 'sapilio-183.json'),
    JSON.stringify({ item: 183, owner: 'Sapilio' }),
  );
  writeFileSync(
    path.join(dir, 'decisions', 'other-1.json'),
    JSON.stringify({ item: 1, owner: 'other' }),
  );
  writeFileSync(path.join(dir, 'decisions', 'broken.json'), '{壊れた');

  const first = syncDirectory(dir, built, new Set([185]));
  assert.deepEqual(first.written, ['sapilio-185.json']);
  assert.deepEqual(first.moved.sort(), ['other-1.json', 'sapilio-183.json']);
  assert.equal(existsSync(path.join(dir, 'done', 'sapilio-183.json')), true);
  assert.equal(
    existsSync(path.join(dir, 'decisions', 'broken.json')),
    true,
    '読めないfileは動かさない',
  );

  // 同じ内容は書き直さない（更新時刻が変わらない）
  const target = path.join(dir, 'decisions', 'sapilio-185.json');
  const old = new Date(Date.now() - 60_000);
  utimesSync(target, old, old);
  const before = statSync(target).mtimeMs; // 設定した時刻の丸め（ms未満）に依らず、書き直していないかだけを比べる
  const second = syncDirectory(dir, built, new Set([185]));
  assert.deepEqual(second.unchanged, ['sapilio-185.json']);
  assert.equal(statSync(target).mtimeMs, before);
  assert.equal(readFileSync(target, 'utf8'), serialize(built[0]!.json));
});

test('--botを指定したときは、そのbotのJSONだけをdone/へ移す', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'decisions'));
  writeFileSync(path.join(dir, 'decisions', 'a-1.json'), JSON.stringify({ item: 1, owner: 'a' }));
  writeFileSync(path.join(dir, 'decisions', 'b-2.json'), JSON.stringify({ item: 2, owner: 'b' }));
  const report = syncDirectory(dir, [], new Set(), 'a');
  assert.deepEqual(report.moved, ['a-1.json']);
  assert.equal(existsSync(path.join(dir, 'decisions', 'b-2.json')), true);
});

const NOTE_BLOCK = `報告です。
説明: 書影の仕様を図にまとめました
要点: 子issueは5つに分けます
  足した判断は6件です
資料: 仕様 | http://localhost:41783/SOL-2209/spec.html
資料: PR #1 | https://github.com/example/product/pull/1
画像: /SOL-2209/overview.png

ほかの文章。`;

test('説明の書式ブロックを読む（Needs youの書式とは別。説明:の行が無ければnull）', () => {
  const block = parseNoteBlock(NOTE_BLOCK);
  assert.equal(block?.title, '書影の仕様を図にまとめました');
  assert.deepEqual(block?.points, ['子issueは5つに分けます', '足した判断は6件です']);
  assert.equal(block?.links.length, 2);
  assert.equal(block?.image, '/SOL-2209/overview.png');
  assert.equal(parseNoteBlock('ただの文章'), null);
  assert.equal(parseNoteBlock(BLOCK), null, '決めてほしいことの書式は、説明ではない');
  assert.throws(() => parseNoteBlock('説明: 題'), /要点は1〜3行/);
  assert.throws(() => parseNoteBlock('説明:\n要点: a'), /題が空/);
  assert.throws(
    () => parseNoteBlock('説明: 題\n要点: a\n要点: b\n要点: c\n要点: d'),
    /要点は1〜3行/,
  );
  assert.throws(() => parseNoteBlock('説明: 題\n要点: a\n資料: x | ftp://y'), /資料のURL/);
  assert.throws(() => parseNoteBlock('説明: 題\n要点: a\n画像: /a.png\n画像: /b.png'), /画像は1つ/);
});

test('説明から notes/ のJSONを作る：Needs youでなくてよく、最新の説明のcommentを使い、画面と同じ検証に通る', () => {
  const evs: ItemEvent[] = [
    {
      kind: 'commented',
      data: { text: '説明: 古い題\n要点: 古い' },
      at: Date.parse('2026-12-01T00:00:00Z'),
    },
    { kind: 'commented', data: { text: NOTE_BLOCK }, at: Date.parse('2026-12-02T03:00:00Z') },
    {
      kind: 'commented',
      data: { text: '説明の無いcomment' },
      at: Date.parse('2026-12-02T04:00:00Z'),
    },
  ];
  const { file, warnings } = buildNoteFile(item({ status: 'in_progress' }), evs, undefined);
  assert.deepEqual(warnings, []);
  assert.equal(file.name, 'sapilio-185.json');
  const checked = parseNote(serialize(file.json), file.name);
  assert.ok(checked.ok);
  if (!checked.ok) return;
  assert.equal(checked.card.title, '書影の仕様を図にまとめました');
  assert.equal(checked.card.since, Date.parse('2026-12-02T03:00:00Z'));
  assert.equal(checked.card.see[0]?.url, '/SOL-2209/spec.html');
  assert.equal(checked.card.links[0]?.label, 'PR #1');
  assert.equal(checked.card.image?.url, '/SOL-2209/overview.png');
  assert.throws(() => buildNoteFile(item(), events('ただの文章'), undefined), /説明のcomment/);
  // 読めない画像は警告して除く
  const bad = buildNoteFile(
    item(),
    [{ kind: 'commented', data: { text: '説明: 題\n要点: a\n画像: /SOL-1/x.html' }, at: 1 }],
    undefined,
  );
  assert.match(bad.warnings[0] ?? '', /画像を読めません/);
  assert.equal(bad.file.json.image, undefined);
});

test('notes/ に書く：同じ内容は書き直さず、検証に通らないものは書かない。decisions/には触れない', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sapilio-cockpit-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { file } = buildNoteFile(item(), events(NOTE_BLOCK), undefined);
  const first = writeNotes(dir, [file]);
  assert.deepEqual(first.written, ['sapilio-185.json']);
  const target = path.join(dir, 'notes', 'sapilio-185.json');
  const old = new Date(Date.now() - 60_000);
  utimesSync(target, old, old);
  const before = statSync(target).mtimeMs;
  assert.deepEqual(writeNotes(dir, [file]).unchanged, ['sapilio-185.json']);
  assert.equal(statSync(target).mtimeMs, before);
  const broken = writeNotes(dir, [
    { name: 'x-1.json', json: { item: 1, owner: 'x', title: 't', points: [] } },
  ]);
  assert.equal(broken.skipped.length, 1);
  assert.equal(existsSync(path.join(dir, 'notes', 'x-1.json')), false);
  assert.equal(existsSync(path.join(dir, 'decisions')), false);
});
