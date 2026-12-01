// コックピット（判断の道具。Linear project P-SOL-15「Decisions」）の生成。
//
// 正本はOrcaのitem（`orca bot item list/show`）。「Needs you」のitemの問い・選択肢・推奨・資料リンクを読み、
// 案件のまとまり（itemの持ち主bot→案件issue→決定）は、itemのissue番号（SOL-N）とLinear issueの標題で決める。
// 画面（decisions-cockpit.html）はJSONから描く。HTMLは手で書き換えない。itemに無い情報は捏造せず「未記入」と出す。
//
// 使い方：`bin/node tools/illustrate/src/decisions-cockpit.ts [--bot <bot名。省略すると全bot>] [--out <dir>]`
// 決定カードの中身は、Needs youにするときのcommentの書式ブロック（parseDecisionBlock）から読む。書式が無い・壊れているitemは「未記入」。
// 出力：共有ドライブ Engineering/Projects/P-SOL-15/ の index.html（画面）と decisions.json（データ）。
// Linearは読み取りだけ。keyは`bin/secret-run`の子processの中にだけある（`linear`の子命令）。

import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const LINEAR_API_URL = 'https://api.linear.app/graphql';
const NIL = '未記入';
const VIEWER_HOSTS = new Set(['localhost:41783', '127.0.0.1:41783', 'viewer.example.com']);
const NO_OWNER = '持ち主不明';

// ---- 型（itemのJSONのうち、使う所だけ） ----

interface ItemEvent {
  id: string;
  kind: string;
  data?: { text?: string; from?: string; to?: string; ask?: unknown } | null;
  at: number;
}
interface ItemLink {
  kind: string;
  title?: string | null;
  state?: string | null;
  settledAt?: number | null;
  report?: { subject?: string; body?: string } | null;
  pr?: { url?: string; number?: number; title?: string } | null;
}
export interface Item {
  number: number;
  owner?: { name: string } | null;
  title: string;
  description?: string | null;
  doneMeans?: string | null;
  status: string;
  question?: {
    text?: string;
    gist?: string;
    decisions?: { question: string; replies: { label: string; recommended: boolean }[] }[];
  } | null;
  links?: ItemLink[];
}
export interface LinearIssue {
  number: number;
  title: string;
  url: string;
  state?: { name: string } | null;
  project?: { name: string; url?: string } | null;
}

// ---- 純関数 ----

const ISSUE_RE = /SOL-(\d+)/g;

function issueNumbersIn(text: string | null | undefined): number[] {
  return [...(text ?? '').matchAll(ISSUE_RE)].map((m) => Number(m[1]));
}

/**
 * itemがどのissueの件かを決める。優先：題の先頭のSOL-N → 作業（dispatch）の題（新しい順）→ 問い → 説明 → 経緯。
 * 説明には「過去に直したissue」の番号が混ざるので、現在の作業の題を先にする。
 */
export function issueNumberOf(item: Item, events: ItemEvent[] = []): number | null {
  const head = /^\s*SOL-(\d+)/.exec(item.title);
  if (head) return Number(head[1]);
  const dispatches = [...(item.links ?? [])].reverse().map((l) => l.title);
  const sources = [
    ...dispatches,
    item.question?.text,
    item.description,
    item.title,
    ...[...events].reverse().map((e) => e.data?.text),
  ];
  for (const source of sources) {
    const found = issueNumbersIn(source);
    if (found.length) return found[0] ?? null;
  }
  return null;
}

export function cleanLabel(label: string): string {
  return label
    .replace(/\s*\(recommended\)\s*$/i, '')
    .replace(/[（(]推奨[）)]\s*$/, '')
    .trim();
}

const URL_RE = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'*+,;=%-]+/g;

/** 括弧の外の「。」と改行で文に分ける（括弧の中の「。」では切らない） */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if ('（(「『'.includes(ch)) depth++;
    if ('）)」』'.includes(ch)) depth = Math.max(0, depth - 1);
    if (ch === '\n' && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
    if (ch === '。' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 質問文の前置き（状況）。先頭2文までを2行として出し、全文は詳細に出す。URLだけを指す文（「見る場所：」など）は資料リンクに任せて落とす */
export function situationLines(item: Item): { lines: string[]; full: string } {
  const raw = (item.question?.gist ?? item.question?.text?.split(/\n\s*\n/)[0] ?? '').trim();
  const sentences = splitSentences(raw)
    .map((sentence) => {
      const hadUrl = URL_RE.test(sentence);
      URL_RE.lastIndex = 0;
      if (!hadUrl) return sentence;
      const rest = sentence
        .replace(URL_RE, '')
        .replace(/[（(]\s*[）)]/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
      // URLを指すだけの文（「見る場所：」「比較：」など）は、資料リンクに任せる
      return /[:：]\s*[（(]?[^）)]*[）)]?$/.test(rest) && rest.length < 40 ? '' : rest;
    })
    .filter(Boolean);
  return { lines: sentences.slice(0, 2), full: raw };
}

// ---- 決定カードの書式（Needs youにするときのcommentのブロック） ----
//
//   決めないと: <1行>
//   状況: <1〜2行>
//   選択肢:
//   1 | <名前> | <説明> | 費用: <…> | 期間: <…> | リスク: <…>
//   2 | …
//   推奨: <番号> | <理由1行>
//   資料: <表示名> | <URL>   （複数行可）
//   画像: <選択肢番号> | <viewerのパス（/SOL-N/… か /data/…）>   （任意。複数行可。無ければ画像なし）
//   工数: <選択肢番号> | <数値>   （任意。複数行可。棒の長さ用。無ければ棒なし）

export interface DecisionBlock {
  cost0?: string;
  situation: string[];
  options: {
    n: string;
    d: string;
    f: { 費用?: string; 期間?: string; リスク?: string };
    img?: string;
    effort?: number;
  }[];
  rec?: { k: number; why: string };
  links: { label: string; href: string }[];
}

const LABELS = ['決めないと', '状況', '選択肢', '推奨', '資料', '画像', '工数'] as const;
const LABEL_LINE = new RegExp(`^\\s*(${LABELS.join('|')})\\s*[:：]\\s*(.*)$`);
const OPTION_LINE = /^\s*(\d+)\s*[|｜]\s*(.*)$/;
/** 画像は、viewerが配るパスだけ（共有ドライブの/SOL-N/・/P-SOL-N/、またはHDDの/data/） */
const IMAGE_PATH = /^\/(?:(?:P-)?SOL-\d+|data)\/[^\s"'<>]+$/;
const FIELD = /^(費用|期間|リスク)\s*[:：]\s*(.*)$/;

/** commentのブロックを読む。書式が無ければnull、あるのに壊れていればErrorを投げる */
export function parseDecisionBlock(text: string): DecisionBlock | null {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const label = LABEL_LINE.exec(line);
    if (label) {
      current = label[1] as string;
      sections.set(current, [...(sections.get(current) ?? []), (label[2] ?? '').trim()]);
    } else if (current && current !== '選択肢' && line.trim()) {
      // 状況などの続きの行（空行で書式は終わる）
      sections.get(current)?.push(line.trim());
    } else if (current === '選択肢' && OPTION_LINE.test(line)) {
      sections.get(current)?.push(line.trim());
    } else if (!line.trim()) {
      current = null;
    }
  }
  if (!sections.size) return null;

  const optionLines = (sections.get('選択肢') ?? []).filter((l) => OPTION_LINE.test(l));
  if (optionLines.length < 2) throw new Error('選択肢が2つ以上ありません');
  const options: DecisionBlock['options'] = optionLines.map((line, index) => {
    const m = OPTION_LINE.exec(line) as RegExpExecArray;
    if (Number(m[1]) !== index + 1)
      throw new Error(`選択肢の番号が ${index + 1} ではありません: ${line}`);
    const parts = (m[2] ?? '').split(/\s*[|｜]\s*/).map((p) => p.trim());
    const name = parts.shift() ?? '';
    if (!name) throw new Error(`選択肢${index + 1}に名前がありません`);
    const f: DecisionBlock['options'][number]['f'] = {};
    let d = '';
    for (const part of parts) {
      const field = FIELD.exec(part);
      if (field) f[field[1] as '費用' | '期間' | 'リスク'] = (field[2] ?? '').trim();
      else if (!d) d = part;
    }
    return { n: name, d, f };
  });

  let rec: DecisionBlock['rec'];
  const recLine = sections.get('推奨')?.[0];
  if (recLine !== undefined) {
    const [num = '', ...why] = recLine.split(/\s*[|｜]\s*/);
    const k = Number(num.trim());
    if (!Number.isInteger(k) || k < 1 || k > options.length)
      throw new Error(`推奨の番号が選択肢にありません: ${recLine}`);
    rec = { k: k - 1, why: why.join(' | ').trim() };
  }

  const links: DecisionBlock['links'] = [];
  for (const line of sections.get('資料') ?? []) {
    if (!line) continue;
    const [label = '', url = ''] = line.split(/\s*[|｜]\s*/);
    if (!/^https?:\/\//.test(url.trim())) throw new Error(`資料のURLが読めません: ${line}`);
    links.push({ label: label.trim(), href: url.trim() });
  }

  // 選択肢ごとの任意の情報：画像・工数
  for (const line of sections.get('画像') ?? []) {
    if (!line) continue;
    const [num = '', value = ''] = line.split(/\s*[|｜]\s*/);
    const option = options[Number(num.trim()) - 1];
    if (!option) throw new Error(`画像の選択肢番号が選択肢にありません: ${line}`);
    if (!IMAGE_PATH.test(value.trim()))
      throw new Error(`画像のパスが読めません（/SOL-N/… か /data/…）: ${line}`);
    option.img = value.trim();
  }
  for (const line of sections.get('工数') ?? []) {
    if (!line) continue;
    const [num = '', value = ''] = line.split(/\s*[|｜]\s*/);
    const option = options[Number(num.trim()) - 1];
    const effort = Number(value.trim());
    if (!option) throw new Error(`工数の選択肢番号が選択肢にありません: ${line}`);
    if (!value.trim() || !Number.isFinite(effort) || effort < 0)
      throw new Error(`工数が数値ではありません: ${line}`);
    option.effort = effort;
  }

  const one = (name: string) => (sections.get(name) ?? []).join(' ').trim() || undefined;
  return {
    cost0: one('決めないと'),
    situation: (sections.get('状況') ?? []).filter(Boolean).slice(0, 2),
    options,
    rec,
    links,
  };
}

export interface DocLink {
  label: string;
  href: string;
  /** viewer内のページか、外部か */
  viewer: boolean;
  /** viewerのページなら`SOL-N/ファイル`。題を、共有ドライブのHTMLの<title>から付けるために持つ */
  path?: string;
}

/** `SOL-2208/a.html`を、共有ドライブ上の（識別子, 識別子からの相対path）に分ける */
export function splitViewerPath(viewerPath: string): { id: string; file: string } | null {
  const m = /^((?:P-)?SOL-\d+)\/(.+?)(?:[?#].*)?$/.exec(viewerPath);
  return m ? { id: m[1] as string, file: m[2] as string } : null;
}

/** HTMLの<title>。無ければundefined */
export function htmlTitle(html: string): string | undefined {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const text = m?.[1]
    ?.replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return text || undefined;
}

export type TitleOf = (viewerPath: string) => string | undefined;

/**
 * 資料リンクの表示名。URLの文字列は出さない。
 * 優先：書式の表示名 → リンク先HTMLの<title> → 「SOL-N の資料」。PRは「PR #N」、外部は「外部ページ（host）」
 */
export function linkTitle(link: DocLink, named: string | undefined, titleOf: TitleOf): string {
  if (named) return named;
  if (link.path) {
    return (
      titleOf(link.path) ?? `${splitViewerPath(link.path)?.id ?? link.path.split('/')[0]} の資料`
    );
  }
  return link.label;
}

export function linkFromUrl(url: string): DocLink | null {
  const cleaned = url.replace(/[)）」。、.,]+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (VIEWER_HOSTS.has(parsed.host) && parsed.hash.length > 1) {
    return {
      label: parsed.hash.slice(1).replace(/#.*$/, ''),
      href: `/${parsed.hash}`,
      viewer: true,
      path: parsed.hash.slice(1).replace(/#.*$/, ''),
    };
  }
  const pr = /^\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(parsed.pathname);
  if (parsed.host === 'github.com' && pr) {
    return { label: `PR #${pr[2]}`, href: cleaned, viewer: false };
  }
  return {
    label: `外部ページ（${parsed.host}）`,
    href: cleaned,
    viewer: false,
  };
}

export function collectLinks(item: Item, events: ItemEvent[], issue?: LinearIssue): DocLink[] {
  const texts = [
    item.question?.text,
    item.description,
    ...events.map((e) => e.data?.text),
    ...(item.links ?? []).flatMap((l) => [l.report?.body]),
  ];
  const found: DocLink[] = [];
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(/https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'*+,;=%-]+/g)) {
      const link = linkFromUrl(m[0]);
      if (link) found.push(link);
    }
  }
  for (const l of item.links ?? []) {
    if (l.pr?.url) found.push({ label: `PR #${l.pr.number}`, href: l.pr.url, viewer: false });
  }
  if (issue) found.push({ label: `Linear SOL-${issue.number}`, href: issue.url, viewer: false });
  const seen = new Set<string>();
  const unique = found.filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true)));
  // viewer内の資料 → PR → Linear → ほか
  const rank = (l: DocLink) =>
    l.viewer ? 0 : l.label.startsWith('PR') ? 1 : l.label.startsWith('Linear') ? 2 : 3;
  return unique.sort((a, b) => rank(a) - rank(b));
}

function clip(text: string, max: number): string {
  const one = (text.split('\n')[0] ?? '').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export function historyOf(item: Item, events: ItemEvent[]): { at: number; text: string }[] {
  const rows: { at: number; text: string }[] = [];
  for (const e of events) {
    if (e.kind === 'status' && e.data?.to)
      rows.push({ at: e.at, text: `状態：${e.data.from} → ${e.data.to}` });
    if (e.kind === 'commented' && e.data?.text)
      rows.push({ at: e.at, text: clip(e.data.text, 90) });
  }
  for (const l of item.links ?? []) {
    if (l.report?.subject && l.settledAt)
      rows.push({ at: l.settledAt, text: `作業の報告：${clip(l.report.subject, 80)}` });
  }
  return rows.sort((a, b) => a.at - b.at).slice(-8);
}

function waitingSince(events: ItemEvent[]): number | null {
  const entered = [...events]
    .reverse()
    .find((e) => e.kind === 'status' && e.data?.to === 'needs_you');
  return entered?.at ?? null;
}

function slug(text: string): string {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return `p${h.toString(36)}`;
}

export interface CockpitData {
  generatedAt: number;
  source: string;
  linear: 'ok' | 'unavailable';
  projects: {
    id: string;
    n: string;
    issues: { id: string; n: string; no: string; url?: string; state?: string }[];
  }[];
  decisions: Record<string, unknown>[];
  gaps: { item: number; missing: string[] }[];
}

/** itemの最新のNeeds youのcommentの書式ブロック。書式が無ければnull、壊れていればwarnして未記入にフォールバック */
export function blockOf(
  item: Item,
  events: ItemEvent[],
  replyCount: number,
  warn: (message: string) => void,
): DecisionBlock | null {
  const latest = [...events].reverse().find((e) => e.kind === 'commented' && e.data?.ask);
  if (!latest?.data?.text) return null;
  try {
    const block = parseDecisionBlock(latest.data.text);
    if (!block) return null;
    if (replyCount !== 1) throw new Error('問いが複数あるitemには書式を使えません');
    const asked = item.question?.decisions?.[0]?.replies.length ?? 0;
    if (block.options.length !== asked) {
      throw new Error(
        `書式の選択肢（${block.options.length}）が、問いの選択肢（${asked}）と合いません`,
      );
    }
    return block;
  } catch (error) {
    warn(
      `item ${item.number}: 決定カードの書式を読めませんでした（未記入で出します）: ${(error as Error).message}`,
    );
    return null;
  }
}

export function buildCockpit(
  entries: { item: Item; events: ItemEvent[] }[],
  linear: Map<number, LinearIssue>,
  now: number,
  linearOk: boolean,
  warn: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
  titleOf: TitleOf = () => undefined,
): CockpitData {
  // いちばん上は、itemの持ち主（bot）。その下が案件（issue）
  const projects = new Map<string, CockpitData['projects'][number]>();
  const decisions: Record<string, unknown>[] = [];
  const gaps: CockpitData['gaps'] = [];

  for (const { item, events } of entries) {
    const decs = item.question?.decisions ?? [];
    // 決めること = Needs youだけ。Waiting・In progressなどは出さない
    if (item.status !== 'needs_you' || !decs.length) continue;
    const no = issueNumberOf(item, events);
    const issue = no === null ? undefined : linear.get(no);
    const ownerName = item.owner?.name ?? NO_OWNER;
    const pid = slug(ownerName);
    const project = projects.get(pid) ?? { id: pid, n: ownerName, issues: [] };
    projects.set(pid, project);
    const iid = no === null ? `item-${item.number}` : `SOL-${no}`;
    if (!project.issues.find((i) => i.id === iid)) {
      project.issues.push({
        id: iid,
        n: issue?.title ?? (no === null ? item.title : `SOL-${no}（標題を取得できていません）`),
        no: no === null ? `item ${item.number}` : `SOL-${no}`,
        url: issue?.url,
        state: issue?.state?.name,
      });
    }

    const block = blockOf(item, events, decs.length, warn);
    const { lines: askLines, full } = situationLines(item);
    const lines = block?.situation.length ? block.situation : askLines;
    const since = waitingSince(events);
    const days = since === null ? null : Math.floor((now - since) / 86_400_000);
    const missing = new Set<string>();
    const raw: { link: DocLink; named?: string }[] = block?.links.length
      ? [
          ...block.links.map((l) => ({
            link: linkFromUrl(l.href) ?? { label: l.href, href: l.href, viewer: false },
            named: l.label || undefined,
          })),
          ...(issue
            ? [{ link: { label: `Linear SOL-${issue.number}`, href: issue.url, viewer: false } }]
            : []),
        ]
      : collectLinks(item, events, issue).map((link) => ({ link }));
    const links = raw.map(({ link, named }) => ({
      label: linkTitle(link, named, titleOf),
      href: link.href,
      viewer: link.viewer,
    }));
    if (!block)
      for (const m of ['決めないと、どうなるか', '選択肢ごとの費用・期間・リスク', '推奨の理由'])
        missing.add(m);
    else {
      if (!block.cost0) missing.add('決めないと、どうなるか');
      if (block.rec && !block.rec.why) missing.add('推奨の理由');
      if (block.options.some((o) => !o.f.費用 || !o.f.期間 || !o.f.リスク))
        missing.add('選択肢ごとの費用・期間・リスク');
    }

    decs.forEach((dec, qi) => {
      const recIndex = block
        ? block.rec
          ? block.rec.k
          : -1
        : dec.replies.findIndex((r) => r.recommended);
      const opts = (
        block?.options ??
        dec.replies.map((r): DecisionBlock['options'][number] => ({
          n: cleanLabel(r.label),
          d: '',
          f: {},
        }))
      ).map((o, k) => ({
        n: o.n,
        d: o.d,
        f: [
          ['費用', o.f.費用 || NIL],
          ['期間', o.f.期間 || NIL],
          ['リスク', o.f.リスク || NIL],
        ],
        ...(o.img ? { img: o.img } : {}),
        ...(o.effort !== undefined ? { effort: o.effort } : {}),
        rec: k === recIndex ? block?.rec?.why || NIL : '',
        recommended: k === recIndex,
      }));
      decisions.push({
        id: `${item.number}-${qi}`,
        item: item.number,
        itemTitle: item.title,
        p: pid,
        i: iid,
        q: dec.question,
        ctx: lines,
        urg: days === null ? '' : days === 0 ? '今日から待ち' : `決定待ち ${days}日`,
        cost0: block?.cost0 || NIL,
        opts,
        hasRec: recIndex >= 0,
        detail: {
          bg: full,
          done: item.doneMeans ?? '',
          desc: item.description ?? '',
          links,
          hist: historyOf(item, events),
        },
      });
    });
    if (!full && !block?.situation.length) missing.add('状況');
    gaps.push({ item: item.number, missing: [...missing] });
  }

  // 並び：決定待ちが長い順
  decisions.sort((a, b) => daysOf(b) - daysOf(a));
  return {
    generatedAt: now,
    source: 'Orcaのitem（Needs you）＋Linear（issueの標題）',
    linear: linearOk ? 'ok' : 'unavailable',
    projects: [...projects.values()],
    decisions,
    gaps,
  };
}

function daysOf(d: Record<string, unknown>): number {
  const m = /(\d+)日/.exec(String(d.urg ?? ''));
  return m ? Number(m[1]) : 0;
}

/** JSONを`<script>`へ埋め込むときの、閉じタグ・行区切りの逃がし */
export function embedJson(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(new RegExp('\\u2028', 'g'), '\\\\u2028')
    .replace(new RegExp('\\u2029', 'g'), '\\\\u2029');
}

export function render(template: string, data: CockpitData): string {
  if (!template.includes('/*COCKPIT_DATA*/null')) throw new Error('template has no data slot');
  return template.replace('/*COCKPIT_DATA*/null', () => embedJson(data));
}

// ---- 外部（orca・Linear・ファイル） ----

function run(file: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000, env },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${file} ${args.join(' ')}: ${stderr || error.message}`));
        else resolve(stdout);
      },
    );
  });
}

async function orcaJson<T>(args: string[]): Promise<T> {
  const parsed = JSON.parse(await run('orca', [...args, '--json'])) as {
    ok: boolean;
    result: T;
    error?: { message: string };
  };
  if (!parsed.ok) throw new Error(parsed.error?.message ?? 'orca failed');
  return parsed.result;
}

async function loadItems(bots: string[]): Promise<{ item: Item; events: ItemEvent[] }[]> {
  const out: { item: Item; events: ItemEvent[] }[] = [];
  const numbers: number[] = [];
  for (const bot of bots) {
    const listed = await orcaJson<{ items: Item[] }>([
      'bot',
      'item',
      'list',
      '--bot',
      bot,
      '--status',
      'needs_you',
      '--limit',
      '100',
    ]);
    numbers.push(...listed.items.map((i) => i.number));
  }
  for (const number of numbers) {
    const shown = await orcaJson<{ item: Item; events: ItemEvent[] }>([
      'bot',
      'item',
      'show',
      String(number),
    ]);
    out.push({ item: shown.item, events: shown.events });
  }
  return out;
}

export async function fetchLinear(
  numbers: readonly number[],
  apiKey: string,
): Promise<Map<number, LinearIssue>> {
  const query = `query { issues(first: 250, filter: { team: { key: { eq: "SOL" } }, number: { in: [${numbers.join(',')}] } }) { nodes { number title url state { name } project { name url } } } }`;
  const response = await fetch(process.env.COCKPIT_LINEAR_API_URL || LINEAR_API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: apiKey },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Linear responded ${response.status}`);
  const body = (await response.json()) as {
    data?: { issues?: { nodes?: LinearIssue[] } };
    errors?: unknown;
  };
  if (body.errors || !body.data?.issues?.nodes) throw new Error('Linear returned an error');
  return new Map(body.data.issues.nodes.map((n) => [n.number, n]));
}

/** keyは`bin/secret-run`の子processの中にだけある */
async function loadLinear(
  numbers: number[],
): Promise<{ map: Map<number, LinearIssue>; ok: boolean }> {
  if (!numbers.length) return { map: new Map(), ok: true };
  try {
    const stdout = await run(path.join(REPO, 'bin/secret-run'), [
      '--',
      process.execPath,
      fileURLToPath(import.meta.url),
      'linear',
      ...numbers.map(String),
    ]);
    const list = JSON.parse(stdout) as LinearIssue[];
    return { map: new Map(list.map((n) => [n.number, n])), ok: true };
  } catch (error) {
    process.stderr.write(
      `Linearを取得できませんでした（標題・projectは未取得として出す）: ${(error as Error).message}\n`,
    );
    return { map: new Map(), ok: false };
  }
}

async function outputFile(): Promise<string> {
  const resolved = JSON.parse(
    await run(path.join(REPO, 'bin/illustrate'), [
      'resolve',
      '--id',
      'P-SOL-15',
      '--file',
      'index.html',
    ]),
  ) as { absolutePath: string };
  return resolved.absolutePath;
}

async function outputDir(): Promise<string> {
  return path.dirname(await outputFile());
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** 共有ドライブ上のHTMLの<title>を読む。Engineeringの場所は、P-SOL-15の置き場から割り出す */
async function driveTitles(): Promise<TitleOf> {
  const root = path.dirname(path.dirname(path.dirname(await outputFile())));
  const cache = new Map<string, string | undefined>();
  return (viewerPath) => {
    const parts = splitViewerPath(viewerPath);
    if (!parts) return undefined;
    if (!cache.has(viewerPath)) {
      const dir = path.join(root, parts.id.startsWith('P-') ? 'Projects' : 'Issues', parts.id);
      const file = path.resolve(dir, decodeURIComponent(parts.file));
      let title: string | undefined;
      // 識別子のdirectoryの外は読まない
      if (file.startsWith(`${dir}${path.sep}`)) {
        try {
          title = htmlTitle(readFileSync(file, 'utf8').slice(0, 16_384));
        } catch {
          title = undefined;
        }
      }
      cache.set(viewerPath, title);
    }
    return cache.get(viewerPath);
  };
}

async function main(): Promise<void> {
  const only = arg('bot');
  const bots = only
    ? [only]
    : (await orcaJson<{ bots: { name: string }[] }>(['bot', 'list'])).bots.map((b) => b.name);
  const entries = await loadItems(bots);
  const numbers = [
    ...new Set(
      entries.map((e) => issueNumberOf(e.item, e.events)).filter((n): n is number => n !== null),
    ),
  ];
  const { map, ok } = await loadLinear(numbers);
  const data = buildCockpit(entries, map, Date.now(), ok, undefined, await driveTitles());
  const dir = arg('out') ?? (await outputDir());
  mkdirSync(dir, { recursive: true });
  const template = readFileSync(path.join(HERE, 'decisions-cockpit.html'), 'utf8');
  writeFileSync(path.join(dir, 'index.html'), render(template, data));
  writeFileSync(path.join(dir, 'decisions.json'), `${JSON.stringify(data, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify({ out: dir, decisions: data.decisions.length, projects: data.projects.length, linear: data.linear, gaps: data.gaps })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'linear') {
    // `secret-run -- node decisions-cockpit.ts linear <番号...>`：keyを持つ子process
    const key = process.env.LINEAR_API_KEY;
    if (!key) process.exit(64);
    fetchLinear(process.argv.slice(3).map(Number).filter(Number.isSafeInteger), key).then(
      (map) => process.stdout.write(JSON.stringify([...map.values()])),
      () => process.exit(1),
    );
  } else {
    main().catch((error) => {
      process.stderr.write(`${(error as Error).message}\n`);
      process.exit(1);
    });
  }
}
