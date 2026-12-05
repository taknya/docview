// Illustrateのビューアの、画面に依らない部分（並び・絞り込み・route・新着の判定）。
// ブラウザがそのまま読む（`/__viewer/model.js`）ので、標準のJavaScriptだけで書く。型は`viewer-model.d.ts`。

/** @typedef {{ id: string, file: string, mtime: number, title?: string }} Entry */

/** 識別子の接頭辞。サーバーの設定（`/__viewer/ids.json`）を、ビューアが起動時に`configureIds`で渡す */
let issuePrefix = '';
let projectPrefix = '';

export function configureIds(ids) {
  issuePrefix = ids.issuePrefix ?? '';
  projectPrefix = ids.projectPrefix ?? '';
}

/** issueの`<接頭辞>N`・projectの`<接頭辞>N`を、番号とissue・projectの別に分ける */
function idParts(id) {
  const number = Number(id.replace(/\D/g, ''));
  return { number, project: projectPrefix && id.startsWith(projectPrefix) ? 1 : 0 };
}

export function entryKey(entry) {
  return `${entry.id}/${entry.file}`;
}

/** 配信するURLのpath。fileの各区切りをencodeする */
export function routeFor(entry) {
  return `/${[entry.id, ...entry.file.split('/')].map(encodeURIComponent).join('/')}`;
}

/** 選択をURLのhashにしたもの。URLとして貼れるよう、routeと同じencodeにする */
export function hashFor(entry) {
  return `#${routeFor(entry).slice(1)}`;
}

/** URLのhashから選択のkeyを取り出す。選択が無ければnull */
export function keyFromHash(hash) {
  const raw = hash.replace(/^#/, '');
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function latestEntry(entries) {
  let latest = null;
  for (const entry of entries) {
    if (!latest || entry.mtime > latest.mtime) latest = entry;
  }
  return latest;
}

/** 知っている更新時刻より新しい最新があれば、そのHTMLを返す */
export function detectArrival(entries, seenMtime) {
  const latest = latestEntry(entries);
  return latest && latest.mtime > seenMtime ? latest : null;
}

/** issueごとにまとめる。`sortBy`は`time`（中の最新更新）か`id`。issueの中は新しい順 */
export function groupEntries(entries, { query = '', sortBy, desc }) {
  const needle = query.trim().toLowerCase();
  const byId = new Map();
  for (const entry of entries) {
    if (needle && !`${entryKey(entry)} ${entry.title ?? ''}`.toLowerCase().includes(needle)) {
      continue;
    }
    const files = byId.get(entry.id) ?? [];
    files.push(entry);
    byId.set(entry.id, files);
  }
  const groups = [...byId].map(([id, files]) => {
    files.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
    return { id, latest: files[0].mtime, title: files.find((file) => file.issueTitle)?.issueTitle, files };
  });
  const direction = desc ? -1 : 1;
  groups.sort((a, b) => {
    if (sortBy === 'id') {
      const left = idParts(a.id);
      const right = idParts(b.id);
      return direction * (left.number - right.number || left.project - right.project);
    }
    return direction * (a.latest - b.latest || a.id.localeCompare(b.id));
  });
  return groups;
}

/** 並んでいるkeyの中で、今のkeyから`delta`だけ動いた先。端で止まり、選択が無ければ先頭 */
export function stepKey(keys, current, delta) {
  if (keys.length === 0) return null;
  const index = current === null ? -1 : keys.indexOf(current);
  if (index === -1) return keys[0];
  return keys[Math.max(0, Math.min(keys.length - 1, index + delta))];
}

/** 更新時刻の表示（端末の時刻で`MM-DD HH:mm`） */
export function formatTime(mtime) {
  const date = new Date(mtime);
  const two = (value) => String(value).padStart(2, '0');
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 番号の表示。issueもprojectも、issueの接頭辞を外す（接頭辞`ABC-`なら、`ABC-1553`→`1553`、`P-ABC-5`→`P-5`） */
export function shortId(id) {
  return issuePrefix ? id.replace(issuePrefix, '') : id;
}

/** 「何分前」の表示。1分未満は「たった今」、24時間までは時間、48時間までは「昨日」、7日までは日、それ以上は`M/D` */
export function formatAgo(mtime, now = Date.now()) {
  const minutes = Math.floor((now - mtime) / 60000);
  if (minutes < 1) return 'たった今';
  if (minutes < 60) return `${minutes}分前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間前`;
  if (hours < 48) return '昨日';
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}日前`;
  const date = new Date(mtime);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/**
 * 更新のドットを付けるか。開いたことがあれば、そのとき見た更新時刻より新しいとき。
 * 開いたことが無ければ、`baseline`（初めて使った時点の最新の更新時刻）より新しいとき
 */
export function isUpdated(entry, seen, baseline) {
  return entry.mtime > (seen[entryKey(entry)] ?? baseline);
}

/** `/__external-media.json`の応答から、外付けHDDが外れているか。外れていると確かに言えるときだけtrue（読めない応答では出さない） */
export function isExternalMediaDisconnected(payload) {
  return payload?.externalMedia?.connected === false;
}
