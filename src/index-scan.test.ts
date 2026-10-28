import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createIllustrationIndex } from './index-scan.ts';

const NOW = Date.parse('2026-10-28T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-index-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'Engineering');
  mkdirSync(path.join(root, 'Issues'), { recursive: true });
  mkdirSync(path.join(root, 'Projects'), { recursive: true });
  /** `ageMs`だけ前に更新されたfileを書く */
  const write = (relative: string, body: string, ageMs = 0) => {
    const destination = path.join(root, relative);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(destination, body);
    const time = new Date(NOW - ageMs);
    utimesSync(destination, time, time);
    return destination;
  };
  const index = () => createIllustrationIndex({ engineeringRoot: root, now: () => NOW });
  return { base, root, write, index };
}

test('issueとprojectのHTMLを、更新が新しい順に{id, file, mtime}で返す', (t) => {
  const { write, index } = setup(t);
  write('Issues/SOL-1/old.html', '<p>old</p>', 3 * DAY);
  write('Issues/SOL-2/new.html', '<p>new</p>', 1000);
  write('Projects/P-SOL-3/mid.html', '<p>mid</p>', DAY);

  assert.deepEqual(
    index()
      .list()
      .map(({ id, file }) => `${id}/${file}`),
    ['SOL-2/new.html', 'P-SOL-3/mid.html', 'SOL-1/old.html'],
  );
  assert.equal(index().list()[0]?.mtime, NOW - 1000);
});

test('サブフォルダのHTMLは相対pathで入り、HTML以外・隠し・秘匿名・symlinkは入らない', (t) => {
  const { base, root, write, index } = setup(t);
  write('Issues/SOL-1/a.html', '<p>a</p>', 1);
  write('Issues/SOL-1/proto/b.htm', '<p>b</p>', 2);
  write('Issues/SOL-1/data.json', '{}', 3);
  write('Issues/SOL-1/shot.png', 'x', 4);
  write('Issues/SOL-1/.hidden.html', '<p>x</p>', 5);
  write('Issues/SOL-1/.git/c.html', '<p>x</p>', 6);
  write('Issues/SOL-1/secret.html', '<p>x</p>', 7);
  write('Issues/SOL-1/private/d.html', '<p>x</p>', 8);
  write('Issues/SOL-X/e.html', '<p>x</p>', 9);
  write('Projects/SOL-1/misplaced.html', '<p>x</p>', 10);
  write('Issues/SOL-1/real.html', '<p>real</p>', 11);
  const outside = path.join(base, 'outside.html');
  writeFileSync(outside, '<p>outside</p>');
  symlinkSync(outside, path.join(root, 'Issues/SOL-1/link.html'));
  symlinkSync(path.join(root, 'Issues/SOL-1'), path.join(root, 'Issues/SOL-9'));

  assert.deepEqual(
    index()
      .list()
      .map(({ id, file }) => `${id}/${file}`),
    ['SOL-1/a.html', 'SOL-1/proto/b.htm', 'SOL-1/real.html'],
  );
});

test('題名は直近14日に更新したHTMLだけ<title>を読み、それ以外はfile名にまかせる', async (t) => {
  const { write, index } = setup(t);
  write(
    'Issues/SOL-1/recent.html',
    '<!doctype html><head><title> SOL-1 広告の仕様 &amp; 比較\n</title></head>',
    2 * DAY,
  );
  write('Issues/SOL-1/old.html', '<title>古い題名</title>', 15 * DAY);
  write('Issues/SOL-1/none.html', '<p>題名なし</p>', 1000);

  const shared = index();
  shared.list();
  await shared.settled();
  const byFile = Object.fromEntries(shared.list().map((entry) => [entry.file, entry]));
  assert.equal(byFile['recent.html']?.title, 'SOL-1 広告の仕様 & 比較');
  assert.equal('title' in (byFile['old.html'] ?? {}), false);
  assert.equal('title' in (byFile['none.html'] ?? {}), false);
});

test('一覧は題名の読み込みを待たず、読めた題名は次の一覧から入る', async (t) => {
  const { write, index } = setup(t);
  write('Issues/SOL-1/a.html', '<title>題名</title>', 1000);
  const shared = index();

  assert.equal('title' in (shared.list()[0] ?? {}), false);
  await shared.settled();
  assert.equal(shared.list()[0]?.title, '題名');
});

test('題名は更新時刻が変わるまで読み直さず、変わったら読み直す', async (t) => {
  const { write, index } = setup(t);
  const target = write('Issues/SOL-1/a.html', '<title>前</title>', 1000);
  const shared = index();
  shared.list();
  await shared.settled();
  assert.equal(shared.list()[0]?.title, '前');

  // 同じ更新時刻・同じ大きさで中身だけ変えても、cacheのままになる
  writeFileSync(target, '<title>後</title>');
  const sameTime = new Date(NOW - 1000);
  utimesSync(target, sameTime, sameTime);
  assert.equal(shared.list()[0]?.title, '前');

  const later = new Date(NOW - 500);
  utimesSync(target, later, later);
  assert.equal(shared.list()[0]?.title, '前');
  await shared.settled();
  assert.equal(shared.list()[0]?.title, '後');
});
