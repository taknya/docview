import assert from 'node:assert/strict';
import test from 'node:test';

import {
  detectArrival,
  entryKey,
  groupEntries,
  hashFor,
  keyFromHash,
  latestEntry,
  routeFor,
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
