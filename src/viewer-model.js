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

/** keyの資料（`<id>`または`<id>/<file>`）。旧の箱のid（`#SOL-12`）だけのときはnull（箱として開く） */
export function findEntry(entries, key) {
  if (!key) return null;
  return entries.find((entry) => entryKey(entry) === key) ?? null;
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

/**
 * 一覧の1行は「箱」。資料の箱（Reports/<id>）は`index.html`、旧の箱（SOL-N）は直下のHTMLをまとめる。
 * 題は、資料は`<title>`、旧はissueの題（無ければ、HTMLが1本ならその題、複数ならid）。新しい順
 */
export function boxesOf(entries) {
  const byId = new Map();
  for (const entry of entries) {
    const files = byId.get(entry.id) ?? [];
    files.push(entry);
    byId.set(entry.id, files);
  }
  return [...byId]
    .map(([id, files]) => {
      files.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
      const first = files[0];
      const doc = first.kind === 'doc';
      const title = doc
        ? titleOf(first)
        : (files.find((file) => file.issueTitle)?.issueTitle ?? (files.length === 1 ? titleOf(first) : id));
      return { id, kind: doc ? 'doc' : 'old', title, refs: refsOf(first), mtime: first.mtime, files };
    })
    .sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id));
}

/** 箱の中のファイルの表示名。題が無ければファイル名 */
export function fileLabel(entry) {
  return entry.title ?? entry.file;
}

/**
 * 探す窓の行。箱の題・ID・関係する仕事で当たれば箱だけ。当たらなくても、箱の中のファイル名・題に当たれば、
 * 当たったファイルを`maxFiles`本まで添える（部品が多い箱で一覧が埋まらないように）。空白で分けた語はすべて当てる
 */
export function searchBoxes(boxes, query, maxFiles = 3) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  for (const box of boxes) {
    const boxText = [box.title, box.id, ...box.refs].join(' ').toLowerCase();
    if (words.every((word) => boxText.includes(word))) {
      rows.push({ box, files: [] });
      continue;
    }
    if (box.kind === 'doc') continue;
    const files = box.files.filter((file) => {
      const text = `${boxText} ${file.file} ${file.title ?? ''}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    if (files.length > 0) rows.push({ box, files: files.slice(0, maxFiles) });
  }
  return rows;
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
