// Docviewのビューアの、画面に依らない部分（探す・route・未読・表示の整形）。
// ブラウザがそのまま読む（`/__viewer/model.js`）ので、標準のJavaScriptだけで書く。型は`viewer-model.d.ts`。

/** @typedef {{ id: string, file: string, mtime: number, title?: string, issueTitle?: string, kind?: 'doc', refs?: string[], boxTitle?: string }} Entry */

/** 識別子の接頭辞とLinear連携。サーバーの設定（`/__viewer/ids.json`）を、ビューアが起動時に`configureIds`で渡す */
let issuePrefix = '';
let linear = false;

export function configureIds(ids) {
  issuePrefix = ids.issuePrefix ?? '';
  linear = ids.linear === true;
}

/** 箱の表紙（資料の箱の`index.html`）か */
const isCover = (entry) => entry.kind === 'doc' && entry.file === 'index.html';

/** 資料の箱の表紙は`<id>`、それ以外（箱の中の別の資料・旧）は`<id>/<file>`が、選択のkey（未読の記録もこれ） */
export function entryKey(entry) {
  return isCover(entry) ? entry.id : `${entry.id}/${entry.file}`;
}

/** .mdか（読める形に変換して出す資料） */
export function isMarkdown(entry) {
  return /\.md$/i.test(entry.file);
}

/** 配信するURLのpath。fileの各区切りをencodeする */
export function routeFor(entry) {
  return `/${[entry.id, ...entry.file.split('/')].map(encodeURIComponent).join('/')}`;
}

/** 選択をURLのhashにしたもの。資料の表紙は`#<id>`、箱の中の別の資料と旧は`#<id>/ファイル名` */
export function hashFor(entry) {
  return isCover(entry) ? `#${encodeURIComponent(entry.id)}` : `#${routeFor(entry).slice(1)}`;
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

/**
 * keyの資料（`<id>`または`<id>/<file>`）。`<id>`だけで、箱に`index.html`が無いときは、箱の直下で更新が最新の1本。
 * 旧の箱のid（`#SOL-12`）だけのときはnull（箱として開く）
 */
export function findEntry(entries, key) {
  if (!key) return null;
  const exact = entries.find((entry) => entryKey(entry) === key);
  if (exact || key.includes('/')) return exact ?? null;
  let latest = null;
  for (const entry of entries) {
    if (entry.kind === 'doc' && entry.id === key && (!latest || entry.mtime > latest.mtime)) latest = entry;
  }
  return latest;
}

export function latestEntry(entries) {
  let latest = null;
  for (const entry of entries) {
    if (!latest || entry.mtime > latest.mtime) latest = entry;
  }
  return latest;
}

/** 関係する仕事。資料の箱は箱の`index.html`の`docview:ref`（箱の全資料に付く。`index.html`が無い箱は資料自身の`docview:ref`）、旧は自分のid */
export function refsOf(entry) {
  return entry.kind === 'doc' ? (entry.refs ?? []) : [entry.id];
}

/** 題。無ければ、資料の表紙はid、箱の中の別の資料はファイル名、旧はファイル名にissueの題を添える（spec.htmlが何本もあっても区別できるように） */
export function titleOf(entry) {
  if (entry.title) return entry.title;
  if (isCover(entry)) return entry.id;
  if (entry.kind === 'doc') return entry.file;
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
 * ファイル名を、版をまとめる名前と版の番号に分ける。末尾の`-v2`（重なった`-v7-v2`も）と頭の番号（`7-`）を取る。
 * 取ると名前が空になるときは取らない。番号なしはv1
 */
function versionName(file) {
  const dot = file.lastIndexOf('.');
  let stem = file.slice(0, dot);
  const numbers = [];
  for (let found; (found = /^(.+)-v(\d+)$/.exec(stem)); stem = found[1]) numbers.unshift(Number(found[2]));
  stem = stem.replace(/^\d+-(?=.)/, '');
  return { name: `${stem}${file.slice(dot).toLowerCase()}`, numbers: numbers.length ? numbers : [1] };
}

/** 版の表示（`v7-v2`。番号なしは`v1`） */
export function versionLabel(entry) {
  return versionName(entry.file).numbers.map((number) => `v${number}`).join('-');
}

/** 版の新しい順。番号の大きいほう（v7 < v7-v2 < v8）、同じなら更新の新しいほう */
function compareVersions(a, b) {
  const x = versionName(a.file).numbers;
  const y = versionName(b.file).numbers;
  for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
    const diff = (y[index] ?? 0) - (x[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.mtime - a.mtime || a.file.localeCompare(b.file);
}

/** 資料の箱の直下のファイルを、版をまとめた資料にする。`versions`は版の新しい順で、`entry`が最新の版 */
function documentsOf(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = `${entry.id}/${versionName(entry.file).name}`;
    const versions = groups.get(key);
    if (versions) versions.push(entry);
    else groups.set(key, [entry]);
  }
  return [...groups].map(([key, versions]) => {
    versions.sort(compareVersions);
    return { key, entry: versions[0], versions };
  });
}

/**
 * 一覧の1行。資料の箱（Reports/<id>）は、直下の資料（.html・.md）1つが1行（版があれば最新の版だけ。箱では束ねない）で、
 * 2行目はID・更新時刻だけ（箱の題は出さない。探すときの当たりには使う）。旧の箱（SOL-N）は従来どおり、直下のHTMLをまとめて1行。新しい順
 */
export function boxesOf(entries) {
  const byId = new Map();
  const rows = [];
  for (const { entry } of documentsOf(entries.filter((other) => other.kind === 'doc'))) {
    rows.push({
      id: entry.id,
      kind: 'doc',
      title: titleOf(entry),
      boxTitle: entry.boxTitle ?? entry.id,
      refs: refsOf(entry),
      mtime: entry.mtime,
      files: [entry],
    });
  }
  for (const entry of entries) {
    if (entry.kind === 'doc') continue;
    const files = byId.get(entry.id) ?? [];
    files.push(entry);
    byId.set(entry.id, files);
  }
  for (const [id, files] of byId) {
    files.sort((a, b) => b.mtime - a.mtime || a.file.localeCompare(b.file));
    const first = files[0];
    const title = files.find((file) => file.issueTitle)?.issueTitle ?? (files.length === 1 ? titleOf(first) : id);
    rows.push({ id, kind: 'old', title, refs: refsOf(first), mtime: first.mtime, files });
  }
  return rows.sort(
    (a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id) || a.files[0].file.localeCompare(b.files[0].file),
  );
}

/** 同じ箱の資料（箱の直下。版はまとめる）を、最新の版の更新が新しい順に。資料の箱だけ（旧は空） */
export function siblingsOf(entries, entry) {
  if (!entry || entry.kind !== 'doc') return [];
  return documentsOf(entries.filter((other) => other.kind === 'doc' && other.id === entry.id)).sort(
    (a, b) => b.entry.mtime - a.entry.mtime || a.entry.file.localeCompare(b.entry.file),
  );
}

/** 資料の関係する仕事。箱の表紙より先に開いた資料など、自分に無いときは、箱の`index.html`のもの */
export function refsFor(entries, entry) {
  if (entry.kind === 'doc' && !entry.refs?.length) {
    return entries.find((other) => other.kind === 'doc' && other.id === entry.id && other.file === 'index.html')?.refs ?? [];
  }
  return refsOf(entry);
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
    const boxText = [box.title, box.boxTitle ?? '', box.id, ...box.refs, ...(box.kind === 'doc' ? [box.files[0].file] : [])]
      .join(' ')
      .toLowerCase();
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

/** Escで閉じるもの。一覧→同じ箱の資料→iの窓の順に、開いているものを1つだけ。無ければnull */
export function escapeTarget({ palette, siblings, info }) {
  if (palette) return 'palette';
  if (siblings) return 'siblings';
  if (info) return 'info';
  return null;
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
