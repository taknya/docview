import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectArrival,
  formatAgo,
  entryKey,
  groupEntries,
  isUpdated,
  hashFor,
  isExternalMediaDisconnected,
  keyFromHash,
  latestEntry,
  routeFor,
  shortId,
  stepKey,
} from './viewer-model.js';

const entries = [
  { id: 'SOL-1529', file: 'quiet-mark.html', mtime: 500, title: '締めの1枚' },
  { id: 'SOL-1547', file: 'spec.html', mtime: 900, title: '広告の仕様' },
  { id: 'SOL-1529', file: 'proto/a.html', mtime: 100 },
  { id: 'P-SOL-5', file: 'plan.html', mtime: 300 },
  { id: 'SOL-24', file: 'region.html', mtime: 50 },
];

const ids = (groups: { id: string }[]) => groups.map((group) => group.id);

test('更新時刻の並びは、issueを中のHTMLの最新更新で、issueの中を新しい順に並べる', () => {
  const groups = groupEntries(entries, { sortBy: 'time', desc: true });
  assert.deepEqual(ids(groups), ['SOL-1547', 'SOL-1529', 'P-SOL-5', 'SOL-24']);
  assert.deepEqual(
    groups[1]?.files.map((file) => file.file),
    ['quiet-mark.html', 'proto/a.html'],
  );
  assert.deepEqual(ids(groupEntries(entries, { sortBy: 'time', desc: false })), [
    'SOL-24',
    'P-SOL-5',
    'SOL-1529',
    'SOL-1547',
  ]);
});

test('issue IDの並びは番号の大きさで比べ、同じ番号ならissueの後にprojectを置く', () => {
  assert.deepEqual(ids(groupEntries(entries, { sortBy: 'id', desc: true })), [
    'SOL-1547',
    'SOL-1529',
    'SOL-24',
    'P-SOL-5',
  ]);
  assert.deepEqual(ids(groupEntries(entries, { sortBy: 'id', desc: false })), [
    'P-SOL-5',
    'SOL-24',
    'SOL-1529',
    'SOL-1547',
  ]);
  const same = [
    { id: 'P-SOL-7', file: 'a.html', mtime: 1 },
    { id: 'SOL-7', file: 'a.html', mtime: 1 },
  ];
  assert.deepEqual(ids(groupEntries(same, { sortBy: 'id', desc: false })), ['SOL-7', 'P-SOL-7']);
});

test('絞り込みは、issue・file・題名の部分一致（大文字小文字を区別しない）', () => {
  assert.deepEqual(ids(groupEntries(entries, { query: 'spec', sortBy: 'time', desc: true })), [
    'SOL-1547',
  ]);
  assert.deepEqual(ids(groupEntries(entries, { query: '締め', sortBy: 'time', desc: true })), [
    'SOL-1529',
  ]);
  assert.deepEqual(
    groupEntries(entries, { query: 'sol-1529/proto', sortBy: 'time', desc: true })[0]?.files.map(
      (file) => file.file,
    ),
    ['proto/a.html'],
  );
  assert.deepEqual(groupEntries(entries, { query: 'zzz', sortBy: 'time', desc: true }), []);
});

test('最新は、更新が一番新しいHTML。無ければnull', () => {
  assert.equal(latestEntry(entries)?.file, 'spec.html');
  assert.equal(latestEntry([]), null);
});

test('routeはfileの各segmentをencodeし、hashは選択を入れて戻せる', () => {
  assert.equal(
    routeFor({ id: 'SOL-1', file: 'mocks/比較 v1.html', mtime: 1 }),
    '/SOL-1/mocks/%E6%AF%94%E8%BC%83%20v1.html',
  );
  const entry = { id: 'SOL-1', file: 'mocks/比較 v1.html', mtime: 1 };
  assert.equal(entryKey(entry), 'SOL-1/mocks/比較 v1.html');
  assert.equal(keyFromHash(hashFor(entry)), 'SOL-1/mocks/比較 v1.html');
  assert.equal(keyFromHash(''), null);
  assert.equal(keyFromHash('#'), null);
});

test('新着は、知っている更新時刻より新しい最新があるときだけ返す', () => {
  assert.equal(detectArrival(entries, 900), null);
  assert.equal(detectArrival(entries, 1000), null);
  assert.equal(detectArrival(entries, 500)?.file, 'spec.html');
  assert.equal(detectArrival([], 0), null);
});

test('前後への移動は、並んでいる順で端で止まる', () => {
  const keys = ['a', 'b', 'c'];
  assert.equal(stepKey(keys, 'b', 1), 'c');
  assert.equal(stepKey(keys, 'b', -1), 'a');
  assert.equal(stepKey(keys, 'c', 1), 'c');
  assert.equal(stepKey(keys, 'a', -1), 'a');
  assert.equal(stepKey(keys, null, 1), 'a');
  assert.equal(stepKey([], 'a', 1), null);
});

test('shortIdは、issueとprojectの「SOL-」を外す', () => {
  assert.equal(shortId('SOL-1553'), '1553');
  assert.equal(shortId('P-SOL-5'), 'P-5');
});

test('formatAgoは、境目の値ごとに「たった今・N分前・N時間前・昨日・N日前・M/D」を返す', () => {
  const now = new Date(2026, 9, 28, 12, 0, 0).getTime();
  const ago = (ms: number) => formatAgo(now - ms, now);
  const second = 1000;
  const minute = 60 * second;
  const hour = 60 * minute;
  const day = 24 * hour;
  assert.equal(ago(59 * second), 'たった今');
  assert.equal(ago(-5 * second), 'たった今');
  assert.equal(ago(minute), '1分前');
  assert.equal(ago(59 * minute), '59分前');
  assert.equal(ago(hour), '1時間前');
  assert.equal(ago(23 * hour), '23時間前');
  assert.equal(ago(24 * hour), '昨日');
  assert.equal(ago(47 * hour), '昨日');
  assert.equal(ago(48 * hour), '2日前');
  assert.equal(ago(6 * day), '6日前');
  assert.equal(ago(7 * day), '10/21');
});

test('groupEntriesは、issueのタイトルを、中のファイルが持っているものから引き継ぐ', () => {
  const groups = groupEntries(
    [
      { id: 'SOL-9', file: 'a.html', mtime: 2 },
      { id: 'SOL-9', file: 'b.html', mtime: 1, issueTitle: '九番' },
      { id: 'SOL-8', file: 'a.html', mtime: 3 },
    ],
    { sortBy: 'time', desc: true },
  );
  assert.deepEqual(
    groups.map((group) => [group.id, group.title]),
    [
      ['SOL-8', undefined],
      ['SOL-9', '九番'],
    ],
  );
});

test('isUpdatedは、前に開いた後に書き換わった・開いたことが無く基準より新しいものだけを更新とする', () => {
  const entry = { id: 'SOL-1', file: 'a.html', mtime: 100 };
  // 開いたことが無い：基準（初めて使った時点の最新）より新しければ更新
  assert.equal(isUpdated(entry, {}, 100), false);
  assert.equal(isUpdated(entry, {}, 99), true);
  // 開いたことがある：そのときの更新時刻より新しければ更新（基準は見ない）
  assert.equal(isUpdated(entry, { 'SOL-1/a.html': 100 }, 0), false);
  assert.equal(isUpdated(entry, { 'SOL-1/a.html': 90 }, 1000), true);
});

test('isExternalMediaDisconnectedは、つながっていないと確かに答えたときだけtrueにする', () => {
  assert.equal(isExternalMediaDisconnected({ externalMedia: { connected: false } }), true);
  assert.equal(isExternalMediaDisconnected({ externalMedia: { connected: true } }), false);
  assert.equal(isExternalMediaDisconnected({}), false);
  assert.equal(isExternalMediaDisconnected(null), false);
  assert.equal(isExternalMediaDisconnected(undefined), false);
});
