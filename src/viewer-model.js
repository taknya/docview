// Docviewのビューアの、画面に依らない部分（探す・route・未読・表示の整形）。
// ブラウザがそのまま読む（`/__viewer/model.js`）ので、標準のJavaScriptだけで書く。型は`viewer-model.d.ts`。

/** @typedef {{ id: string, file: string, mtime: number, title?: string, issueTitle?: string, kind?: 'doc', refs?: string[] }} Entry */

/** 識別子の接頭辞とLinear連携。サーバーの設定（`/__viewer/ids.json`）を、ビューアが起動時に`configureIds`で渡す */
let issuePrefix = '';
let linear = false;

export function configureIds(ids) {
  issuePrefix = ids.issuePrefix ?? '';
  linear = ids.linear === true;
}

/** 資料の箱は`<id>`、旧の資料は`<id>/<file>`が、選択のkey（未読の記録もこれ） */
export function entryKey(entry) {
  return entry.kind === 'doc' ? entry.id : `${entry.id}/${entry.file}`;
}

/** 配信するURLのpath。fileの各区切りをencodeする */
export function routeFor(entry) {
  return `/${[entry.id, ...entry.file.split('/')].map(encodeURIComponent).join('/')}`;
}

/** 選択をURLのhashにしたもの。資料は`#<id>`、旧は`#SOL-N/ファイル名` */
export function hashFor(entry) {
  return entry.kind === 'doc'
    ? `#${encodeURIComponent(entry.id)}`
    : `#${routeFor(entry).slice(1)}`;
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

/** keyの資料を探す。ファイル名の無い旧のid（`#SOL-12`）は、そのidでいちばん新しい資料を開く */
export function findEntry(entries, key) {
  if (!key) return null;
  const exact = entries.find((entry) => entryKey(entry) === key);
  if (exact) return exact;
  if (key.includes('/')) return null;
  return latestEntry(entries.filter((entry) => entry.id === key));
}

export function latestEntry(entries) {
  let latest = null;
  for (const entry of entries) {
    if (!latest || entry.mtime > latest.mtime) latest = entry;
  }
  return latest;
}

/** 関係する仕事。資料の箱は`docview:ref`、旧は自分のid */
export function refsOf(entry) {
  return entry.kind === 'doc' ? (entry.refs ?? []) : [entry.id];
}

/** 題。無ければ、資料はid、旧はファイル名にissueの題を添える（spec.htmlが何本もあっても区別できるように） */
export function titleOf(entry) {
  if (entry.title) return entry.title;
  if (entry.kind === 'doc') return entry.id;
  return entry.issueTitle ? `${entry.file} — ${entry.issueTitle}` : entry.file;
}

/** 資料のIDの形（6文字のCrockford Base32の小文字） */
export function isDocId(id) {
  return /^[0-9a-hjkmnp-tv-z]{6}$/.test(id);
}

/** Linearのissueへのリンク。issueの識別子のときだけ（Linearを使う設定のとき） */
export function linearUrl(ref) {
  if (!linear || !issuePrefix) return null;
  return new RegExp(`^${issuePrefix}\\d+$`).test(ref)
    ? `https://linear.app/issue/${encodeURIComponent(ref)}`
    : null;
}

/** 探す窓の一覧。新しい順。空白で分けた語がすべて、題・ID・関係する仕事・ファイル名のどれかに含まれるものだけ */
export function searchEntries(entries, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return entries
    .filter((entry) => {
      const text = [titleOf(entry), entry.issueTitle ?? '', entryKey(entry), ...refsOf(entry)]
        .join(' ')
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .sort((a, b) => b.mtime - a.mtime || entryKey(a).localeCompare(entryKey(b)));
}

/** 並びの中で、今の位置から`delta`だけ動いた先。端で止まる */
export function stepIndex(length, current, delta) {
  if (length === 0) return 0;
  return Math.max(0, Math.min(length - 1, current + delta));
}

/**
 * 未読か。見たことがあれば、そのとき見た更新時刻より新しいとき。
 * 見たことが無ければ、`baseline`（初めて使った時点の最新の更新時刻）より新しいとき
 */
export function isUnread(entry, seen, baseline) {
  return entry.mtime > (seen[entryKey(entry)] ?? baseline);
}

/** 更新時刻の表示（端末の時刻で`MM-DD HH:mm`） */
export function formatTime(mtime) {
  const date = new Date(mtime);
  const two = (value) => String(value).padStart(2, '0');
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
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

/** `/__external-media.json`の応答から、外付けHDDが外れているか。外れていると確かに言えるときだけtrue（読めない応答では出さない） */
export function isExternalMediaDisconnected(payload) {
  return payload?.externalMedia?.connected === false;
}
