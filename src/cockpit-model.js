// コックピット（Agent Cockpit）の、画面に依らない部分。決定カードのJSONの検証と、変更の判定。
// ブラウザがそのまま読む（`/__cockpit/model.js`）ので、標準のJavaScriptだけで書く。型は`cockpit-model.d.ts`。
//
// 検証の方針：足りない項目は出さない（補わない・捏造しない）。必須の項目が欠ける・型が違うfileは、
// カードにせず、理由つきの「読めないfile」として返す。

/** 実物（see）・画像に使える形：コックピットの置き場の中（`assets/…`）か、viewerのパス（/SOL-N/… /P-SOL-N/…） */
const SOURCE_PATH = /^(?:assets\/|\/(?:P-)?SOL-[1-9][0-9]*\/)[^\s"'<>\\]+$/;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const HTML_EXT = new Set(['.html', '.htm']);
const RISKS = ['low', 'mid', 'high'];
/** コックピットの置き場（相対パスの基準） */
export const COCKPIT_BASE = '/P-SOL-15/';

class Invalid extends Error {}

function fail(path, message) {
  throw new Invalid(`${path}: ${message}`);
}

function text(value, path, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail(path, '必須です');
    return undefined;
  }
  if (typeof value !== 'string') fail(path, '文字列ではありません');
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) fail(path, '空です');
    return undefined;
  }
  return trimmed;
}

function textList(value, path) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(path, '配列ではありません');
  return value.map((v, i) => text(v, `${path}[${i}]`, { required: true }));
}

function extensionOf(source) {
  const name = source.split(/[?#]/)[0].split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

/**
 * 参照するfile（画像・SVG・HTML）を、配信するURLとその種類に直す。
 * 許すのは置き場の中（`assets/…`）とviewerのパスだけ。`..`・外部URL・script等は受けない。
 */
export function resolveSource(source) {
  if (typeof source !== 'string' || !SOURCE_PATH.test(source)) return null;
  if (source.split(/[?#]/)[0].split('/').includes('..')) return null;
  const ext = extensionOf(source);
  const kind = IMAGE_EXT.has(ext) ? 'image' : ext === '.svg' ? 'svg' : HTML_EXT.has(ext) ? 'html' : null;
  if (!kind) return null;
  return { kind, url: source.startsWith('/') ? source : `${COCKPIT_BASE}${source}` };
}

function imageSource(value, path) {
  const source = text(value, path);
  if (source === undefined) return undefined;
  const resolved = resolveSource(source);
  if (!resolved || resolved.kind === 'html')
    fail(path, '画像（png/jpg/webp/gif/avif）かSVGの、assets/…かviewerのパスだけです');
  return resolved;
}

/**
 * 資料リンク。viewerの`/#SOL-N/ファイル`は、issueのフォルダ直下のファイルだけが開ける（サブフォルダの中は
 * Page not foundになる）ので、サブフォルダのファイルは直接のURL（/SOL-N/サブフォルダ/ファイル）で指す。
 */
function linkHref(value, path) {
  const href = text(value, path, { required: true });
  const direct = /^\/(?:P-)?SOL-[1-9][0-9]*\/[^\s"'<>\\]+$/;
  const viewerTop = /^\/#(?:P-)?SOL-[1-9][0-9]*\/[^\s"'<>\\/]+$/;
  if (/^https?:\/\/\S+$/.test(href) || viewerTop.test(href)) return href;
  if (direct.test(href) && !href.split(/[?#]/)[0].split('/').includes('..')) return href;
  if (/^\/#(?:P-)?SOL-[1-9][0-9]*\/[^\s]+\//.test(href))
    fail(path, 'サブフォルダのファイルは、/#SOL-N/… ではなく直接のURL（/SOL-N/サブフォルダ/ファイル）で指します');
  return fail(path, 'http(s)のURL、/SOL-N/…の直接URL、または直下のファイルの/#SOL-N/ファイルだけです');
}

function option(raw, index, path) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(path, 'オブジェクトではありません');
  const risk = text(raw.risk, `${path}.risk`);
  if (risk !== undefined && !RISKS.includes(risk)) fail(`${path}.risk`, 'low / mid / high のどれかです');
  return {
    n: index + 1,
    name: text(raw.name, `${path}.name`, { required: true }),
    desc: text(raw.desc, `${path}.desc`),
    risk,
    pros: textList(raw.pros, `${path}.pros`),
    cons: textList(raw.cons, `${path}.cons`),
    image: imageSource(raw.image, `${path}.image`),
  };
}

function seeEntry(raw, path) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(path, 'オブジェクトではありません');
  const name = text(raw.name, `${path}.name`, { required: true });
  const src = text(raw.src, `${path}.src`, { required: true });
  const resolved = resolveSource(src);
  if (!resolved) fail(`${path}.src`, '画像・SVG・HTMLの、assets/…かviewerのパスだけです');
  return {
    name,
    kind: resolved.kind,
    url: resolved.url,
    tag: text(raw.tag, `${path}.tag`),
    // 画像・SVG自身がサムネイル。HTMLは、画像を別に指したときだけサムネイルを出す
    thumb: resolved.kind === 'html' ? imageSource(raw.image, `${path}.image`) : { kind: resolved.kind, url: resolved.url },
  };
}

/** 資料（see）の一覧。無ければ空 */
function seeList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('see', '配列ではありません');
  return raw.map((x, i) => seeEntry(x, `see[${i}]`));
}

/** 資料リンクの一覧。無ければ空 */
function linkList(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail('links', '配列ではありません');
  return raw.map((l, i) => ({
    label: text(l?.label, `links[${i}].label`, { required: true }),
    href: linkHref(l?.href, `links[${i}].href`),
  }));
}

/** issue（任意。{ no, title?, url? }）。無ければundefined */
function issueOf(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('issue', 'オブジェクトではありません（{ no, title?, url? }）');
  const no = text(raw.no, 'issue.no', { required: true });
  if (!/^SOL-[1-9][0-9]*$/.test(no)) fail('issue.no', 'SOL-N の形ではありません');
  const url = text(raw.url, 'issue.url');
  if (url !== undefined) linkHref(url, 'issue.url');
  return { no, title: text(raw.title, 'issue.title'), url };
}

/** decisions/・notes/のfile名（拡張子なし）。カードのid */
export function idFromFileName(fileName) {
  return fileName.replace(/\.json$/i, '');
}

/**
 * decisions/*.jsonの中身を検証して、カードにする。
 * 戻り値：{ ok: true, card } か { ok: false, error }（error＝読めない理由）
 */
export function parseDecision(source, fileName) {
  try {
    let raw;
    try {
      raw = JSON.parse(source);
    } catch {
      fail('(file)', 'JSONとして読めません');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('(file)', 'オブジェクトではありません');
    if (!Number.isSafeInteger(raw.item) || raw.item <= 0) fail('item', 'Orcaのitem番号（正の整数）が要ります');
    const issue = issueOf(raw.issue); // 任意（Linearのissueに紐づかない件もある）
    if (!Array.isArray(raw.options) || raw.options.length < 2)
      fail('options', '選択肢が2つ以上要ります');
    if (raw.options.length > 4) fail('options', '選択肢は4つまでです');
    const options = raw.options.map((o, i) => option(o, i, `options[${i}]`));
    let recommend;
    if (raw.recommend !== undefined && raw.recommend !== null) {
      const k = raw.recommend.option;
      if (!Number.isInteger(k) || k < 1 || k > options.length)
        fail('recommend.option', '選択肢の番号（1から）ではありません');
      recommend = { option: k, why: text(raw.recommend.why, 'recommend.why') };
    }
    let since;
    if (raw.since !== undefined && raw.since !== null) {
      const t = Date.parse(raw.since);
      if (typeof raw.since !== 'string' || Number.isNaN(t)) fail('since', '日時（ISO 8601）ではありません');
      since = t;
    }
    const see = seeList(raw.see);
    const links = linkList(raw.links);
    return {
      ok: true,
      card: {
        kind: 'decision',
        id: idFromFileName(fileName),
        file: fileName,
        item: raw.item,
        owner: text(raw.owner, 'owner', { required: true }),
        issue,
        ask: text(raw.ask, 'ask', { required: true }),
        context: textList(raw.context, 'context'),
        ifUndecided: text(raw.ifUndecided, 'ifUndecided'),
        since,
        see,
        changes: textList(raw.changes, 'changes'),
        options,
        recommend,
        links,
      },
    };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message, file: fileName };
    throw error;
  }
}

/** 説明・資料のカードの本文の行数の上限（要点は1〜3行） */
export const NOTE_POINTS_MAX = 3;

/**
 * notes/*.jsonを検証して、説明・資料のカードにする。決める操作は無い（選択肢・推奨は持たない）。
 * 戻り値は`parseDecision`と同じ形（card.kind === 'note'）。idは決定カードと重ならないよう`note:`を付け、
 * fileは`notes/<file名>`（manifestの印・資料の更新時刻のキーと同じ）。
 */
export function parseNote(source, fileName) {
  try {
    let raw;
    try {
      raw = JSON.parse(source);
    } catch {
      fail('(file)', 'JSONとして読めません');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('(file)', 'オブジェクトではありません');
    if (!Number.isSafeInteger(raw.item) || raw.item <= 0) fail('item', 'Orcaのitem番号（正の整数）が要ります');
    const points = textList(raw.points, 'points');
    if (points.length < 1 || points.length > NOTE_POINTS_MAX) fail('points', `要点は1〜${NOTE_POINTS_MAX}行です`);
    let since;
    if (raw.since !== undefined && raw.since !== null) {
      const t = Date.parse(raw.since);
      if (typeof raw.since !== 'string' || Number.isNaN(t)) fail('since', '日時（ISO 8601）ではありません');
      since = t;
    }
    return {
      ok: true,
      card: {
        kind: 'note',
        id: `note:${idFromFileName(fileName)}`,
        file: `notes/${fileName}`,
        item: raw.item,
        owner: text(raw.owner, 'owner', { required: true }),
        issue: issueOf(raw.issue),
        title: text(raw.title, 'title', { required: true }),
        points,
        image: imageSource(raw.image, 'image'),
        since,
        see: seeList(raw.see),
        links: linkList(raw.links),
        // 決定カードと同じ形で扱える部分（選択肢・推奨は無い）
        context: [],
        changes: [],
        options: [],
      },
    };
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, error: error.message, file: fileName };
    throw error;
  }
}

/** カードの題：決定カードは問い、説明・資料のカードは題 */
export function cardTitle(card) {
  return card.kind === 'note' ? card.title : card.ask;
}

/** 新しい順（同じ時刻はbot名・item番号・id）に並べる。時刻の無いものは最後 */
export function sortNotes(notes) {
  return [...notes].sort(
    (a, b) =>
      (b.since ?? -Infinity) - (a.since ?? -Infinity) ||
      (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0) ||
      a.item - b.item ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * 「決めた」「既読にした」の記録（id → { m: 記録した時のfileの更新時刻 }）の判定。
 * fileが書き直された（更新時刻が変わった）ら、記録は無効＝決め直し・未読に戻る。
 */
export function isMarked(record, id, mtime) {
  const e = record?.[id];
  return e !== undefined && e !== null && e.m === mtime;
}

/** 説明・資料のカードを、未読（新しい順）と既読（新しい順）に分ける */
export function splitNotes(notes, read, mtimes) {
  const sorted = sortNotes(notes);
  return {
    unread: sorted.filter((n) => !isMarked(read, n.id, mtimes[n.file])),
    read: sorted.filter((n) => isMarked(read, n.id, mtimes[n.file])),
  };
}

/** manifestの内容から、変更の有無を比べるための印。名前・大きさ・更新時刻のどれかが変われば変わる */
export function signatureOf(manifest) {
  return [
    ...(manifest?.files ?? []).map((f) => `${f.name}:${f.size}:${f.mtimeMs}`),
    ...(manifest?.notes ?? []).map((f) => `notes/${f.name}:${f.size}:${f.mtimeMs}`),
  ]
    .sort()
    .join('|');
}

/**
 * カードを指す表示：「bot名 #item番号」（例：sapilio-product #238）。item番号はbotごとに採番されるので、
 * 同じ番号が別のbotにある（sapilio-sns #232 と sapilio-product #232）。カードの区別は、この組（bot×item）で行う。
 * カードのid（decisions/のfile名＝<bot>-<item>）が同じ組を指す。
 */
export function itemLabel(card) {
  return `${card.owner} #${card.item}`;
}

/** 決定待ちの長い順に並べ、持ち主（owner）ごとのまとまりにする。まとまりの順は、最も長く待つ件がある順 */
export function groupByOwner(cards) {
  const sorted = [...cards].sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity) || a.item - b.item || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const groups = [];
  for (const card of sorted) {
    let group = groups.find((g) => g.owner === card.owner);
    if (!group) groups.push((group = { owner: card.owner, cards: [] }));
    group.cards.push(card);
  }
  return groups;
}

/** 「決定待ち N日」の表示。日時が無ければ空 */
export function waitingLabel(since, now) {
  if (since === undefined) return '';
  const days = Math.floor((now - since) / 86_400_000);
  return days <= 0 ? '今日から待ち' : `決定待ち ${days}日`;
}

// ---- 更新の知らせ（カードの内容・資料のfileの変化） ----

/** 文字列の短い指紋（FNV-1a 32bit）。内容が同じなら同じ、変われば（ほぼ確実に）変わる */
function hash(textValue) {
  let h = 0x811c9dc5;
  for (let i = 0; i < textValue.length; i += 1) {
    h ^= textValue.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** カードの内容の指紋：問い・選択肢・推奨・資料の一覧。状況の文や待ち始めの日時が変わっても変わらない */
export function contentFingerprint(card) {
  if (card.kind === 'note')
    return hash(
      JSON.stringify([
        card.title,
        card.points,
        card.image?.url ?? null,
        card.see.map((x) => [x.name, x.url, x.tag, x.thumb?.url]),
        card.links.map((l) => [l.label, l.href]),
      ]),
    );
  return hash(
    JSON.stringify([
      card.ask,
      card.options.map((o) => [o.name, o.desc, o.risk, o.pros, o.cons, o.image?.url]),
      card.recommend ? [card.recommend.option, card.recommend.why] : null,
      card.see.map((s) => [s.name, s.url, s.tag, s.thumb?.url]),
    ]),
  );
}

/** 「見た時」の記録：内容の指紋と、資料のfileの更新時刻（url→ms）。資料の一覧がまだ無いときはnull */
export function seenSnapshot(card, assets) {
  return { fp: contentFingerprint(card), a: assets ?? null };
}

/**
 * 最後に見た記録（seen）と今（current）を比べる。変化が無ければnull。
 * content＝カードの内容が変わった、assets＝資料のfileの更新時刻が変わったURL（どちらの記録にもあるものだけ。
 * 資料の足し引きはカードの内容の変化として数える）
 */
export function compareSeen(seen, current) {
  if (!seen) return null;
  const content = seen.fp !== current.fp;
  const assets = [];
  if (seen.a && current.a)
    for (const [url, mtime] of Object.entries(current.a))
      if (Object.hasOwn(seen.a, url) && seen.a[url] !== mtime) assets.push(url);
  return content || assets.length ? { content, assets } : null;
}

// ---- ブラウザのタブへの知らせ（題名・アイコン・通知） ----

export const TAB_BASE_TITLE = 'Agent Cockpit';

/** タブの題名。判断待ち（waiting）と更新あり（updated）の件数を前に付ける。両方0なら元の題名 */
export function tabTitle({ waiting, updated }, base = TAB_BASE_TITLE) {
  const parts = [];
  if (waiting > 0) parts.push(`判断${waiting}`);
  if (updated > 0) parts.push(`更新${updated}`);
  return parts.length ? `(${parts.join('・')}) ${base}` : base;
}

/** タブのアイコンのSVG。地は青（通知の橙と見分けるため）。dot＝更新ありのとき、右上に橙の点（画面の「更新あり」と同じ橙）を重ねる */
export function tabIconSvg(dot) {
  const base =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1f5fbf"/><path d="M6.5 21a9.5 9.5 0 1 1 19 0" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><path d="M16 21l5-7" stroke="#fff" stroke-width="2.6" stroke-linecap="round"/><circle cx="16" cy="21" r="2.4" fill="#fff"/>';
  const dotSvg = dot ? '<circle cx="24.5" cy="7.5" r="6.5" fill="#f0a458" stroke="#fff" stroke-width="2.2"/>' : '';
  return `${base}${dotSvg}</svg>`;
}

export function tabIconHref(dot) {
  return `data:image/svg+xml,${encodeURIComponent(tabIconSvg(dot))}`;
}

/**
 * 通知を出す件を決める。items＝今「更新あり」のカード（id・key＝更新の印・title・body）、
 * notified＝すでに扱った {id: key}。出すのは、新しい key で、タブが裏（hidden）で、許可済み（granted）のときだけ。
 * first（最初の読み込み）では何も出さず、今ある更新を扱い済みにする。
 * 画面が表にあるあいだに入った更新も、扱い済みにする（あとで裏に回ったときに、古い更新を知らせない）。
 * 戻り：fire＝出す通知（tag＝カードごとに1つ）、notified＝次の記録（もう更新の無いカードは消える）
 */
export function planNotices(items, notified, { hidden, granted, first }) {
  const fire = [];
  const next = {};
  for (const it of items) {
    next[it.id] = it.key;
    if (!first && hidden && granted && notified[it.id] !== it.key)
      fire.push({ id: it.id, title: it.title, body: it.body, tag: `cockpit-${it.id}` });
  }
  return { fire, notified: next };
}
