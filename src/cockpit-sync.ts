// コックピットの決定カード（`Projects/P-SOL-15/decisions/<bot>-<item番号>.json`）を、Orcaのitemから作る。
//
// 使い方：`bin/node tools/illustrate/src/cockpit-sync.ts [--bot <bot名。省略すると全bot>] [--out <P-SOL-15のdir>]`
// 説明・資料のカード：`bin/node tools/illustrate/src/cockpit-sync.ts --item <item番号[,…]>`（下の「説明・資料の書式ブロック」）
// itemを Needs you にした直後に呼ぶ（LLMは使わない・数秒）。
//
// - Needs you の各itemの最新のコメントの書式ブロック（決めないと／状況／選択肢／推奨／資料／画像／工数）から、JSONを作る。
//   書式が無い・壊れているitemは、itemの問い・選択肢の名前だけで作る（無い項目は書かない・補わない）。
// - 中身が変わらなければfileを書き直さない（画面の「更新あり」を出さない）。
// - Needs you で無くなったitemのJSONは、decisions/ から done/ へ移す。
// - 作ったJSONは、画面と同じ検証（cockpit-model.js）に通す。通らないものは書かず、理由を出す。
// Linearは読み取りだけ（issueの標題）。keyは`bin/secret-run`の子processの中にだけある。

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { NOTE_POINTS_MAX, parseDecision, parseNote, resolveSource } from './cockpit-model.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../..');
const LINEAR_API_URL = 'https://api.linear.app/graphql';
const VIEWER_HOSTS = new Set(['localhost:41783', '127.0.0.1:41783', 'viewer.example.com']);

// ---- 型（itemのJSONのうち、使う所だけ） ----

export interface ItemEvent {
  id?: string;
  kind: string;
  data?: { text?: string; from?: string; to?: string; ask?: unknown } | null;
  at: number;
}
export interface Item {
  number: number;
  owner?: { name: string } | null;
  title: string;
  description?: string | null;
  status: string;
  question?: {
    text?: string;
    gist?: string;
    decisions?: { question: string; replies: { label: string; recommended: boolean }[] }[];
  } | null;
  links?: { title?: string | null; pr?: { url?: string; number?: number } | null }[];
}
export interface LinearIssue {
  number: number;
  title: string;
  url: string;
}

// ---- 書式ブロック（Needs youにするときのcommentの書式） ----
//
//   決めないと: <1行>
//   状況: <1〜2行>
//   選択肢:
//   1 | <名前> | <説明> | リスク: <…>
//   推奨: <番号> | <理由1行>
//   資料: <表示名> | <URL>   （複数行可）
//   画像: <選択肢番号> | <viewerのパス>   （任意）
//
// 旧書式の `費用:`・`期間:`（選択肢の行）と `工数:` の行は、画面に出さなくなったので、読んでも捨てる（書いても壊れない）。

export interface DecisionBlock {
  ifUndecided?: string;
  situation: string[];
  options: {
    name: string;
    desc: string;
    risk?: string;
    image?: string;
  }[];
  rec?: { option: number; why: string };
  links: { label: string; href: string }[];
}

// ---- 説明・資料の書式ブロック（決める必要の無い説明。Needs youでなくても、どのitemのcommentにも付けられる） ----
//
//   説明: <題>
//   要点: <1行>   （1〜3行。複数行可）
//   資料: <表示名> | <URL>   （複数行可）
//   画像: <viewerのパス（/SOL-N/… の画像かSVG）>   （任意・1つ）
//
// 決めてほしいことの書式（上）とは別。`説明:` の行があるcommentだけが対象で、`bin/node tools/illustrate/src/cockpit-sync.ts --item <番号>` で
// notes/<bot>-<item>.json になる（itemのNeeds youの状態とは無関係。最新の説明のcommentが使われる）。

export interface NoteBlock {
  title: string;
  points: string[];
  links: { label: string; href: string }[];
  image?: string;
}

const NOTE_LABELS = ['説明', '要点', '資料', '画像'] as const;
const NOTE_LABEL_LINE = new RegExp(`^\\s*(${NOTE_LABELS.join('|')})\\s*[:：]\\s*(.*)$`);

/** commentの説明ブロックを読む。`説明:` の行が無ければnull、あるのに壊れていればErrorを投げる */
export function parseNoteBlock(text: string): NoteBlock | null {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const label = NOTE_LABEL_LINE.exec(line);
    if (label) {
      current = label[1] as string;
      sections.set(current, [...(sections.get(current) ?? []), (label[2] ?? '').trim()]);
    } else if (current && line.trim()) {
      sections.get(current)?.push(line.trim());
    } else if (!line.trim()) {
      current = null;
    }
  }
  if (!sections.has('説明')) return null;

  const title = (sections.get('説明') ?? []).join(' ').trim();
  if (!title) throw new Error('説明の題が空です');
  const points = (sections.get('要点') ?? []).filter(Boolean);
  if (points.length < 1 || points.length > NOTE_POINTS_MAX)
    throw new Error(`要点は1〜${NOTE_POINTS_MAX}行です（${points.length}行）`);
  const links: NoteBlock['links'] = [];
  for (const line of sections.get('資料') ?? []) {
    if (!line) continue;
    const [label = '', url = ''] = line.split(SPLIT);
    if (!/^https?:\/\//.test(url.trim()) && !url.trim().startsWith('/'))
      throw new Error(`資料のURLが読めません: ${line}`);
    links.push({ label: label.trim(), href: url.trim() });
  }
  const images = (sections.get('画像') ?? []).filter(Boolean);
  if (images.length > 1) throw new Error('画像は1つまでです');
  return { title, points, links, image: images[0] };
}

const LABELS = ['決めないと', '状況', '選択肢', '推奨', '資料', '画像', '工数'] as const; // 工数は旧書式（読み捨てる。ラベルとして残すのは、前の欄の続きの行と取り違えないため）;
const LABEL_LINE = new RegExp(`^\\s*(${LABELS.join('|')})\\s*[:：]\\s*(.*)$`);
const OPTION_LINE = /^\s*(\d+)\s*[|｜]\s*(.*)$/;
const FIELD = /^(費用|期間|リスク)\s*[:：]\s*(.*)$/;
const SPLIT = /\s*[|｜]\s*/;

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
    const parts = (m[2] ?? '').split(SPLIT).map((p) => p.trim());
    const name = parts.shift() ?? '';
    if (!name) throw new Error(`選択肢${index + 1}に名前がありません`);
    const option: DecisionBlock['options'][number] = { name, desc: '' };
    for (const part of parts) {
      const field = FIELD.exec(part);
      if (field) {
        const value = (field[2] ?? '').trim();
        // 旧書式の費用・期間は捨てる
        if (field[1] === 'リスク') option.risk = value;
      } else if (!option.desc) option.desc = part;
    }
    return option;
  });

  let rec: DecisionBlock['rec'];
  const recLine = sections.get('推奨')?.[0];
  if (recLine !== undefined) {
    const [num = '', ...why] = recLine.split(SPLIT);
    const k = Number(num.trim());
    if (!Number.isInteger(k) || k < 1 || k > options.length)
      throw new Error(`推奨の番号が選択肢にありません: ${recLine}`);
    rec = { option: k, why: why.join(' | ').trim() };
  }

  const links: DecisionBlock['links'] = [];
  for (const line of sections.get('資料') ?? []) {
    if (!line) continue;
    const [label = '', url = ''] = line.split(SPLIT);
    if (!/^https?:\/\//.test(url.trim()) && !url.trim().startsWith('/'))
      throw new Error(`資料のURLが読めません: ${line}`);
    links.push({ label: label.trim(), href: url.trim() });
  }

  for (const line of sections.get('画像') ?? []) {
    if (!line) continue;
    const [num = '', value = ''] = line.split(SPLIT);
    const option = options[Number(num.trim()) - 1];
    if (!option) throw new Error(`画像の選択肢番号が選択肢にありません: ${line}`);
    option.image = value.trim();
  }
  const one = (name: string) => (sections.get(name) ?? []).join(' ').trim() || undefined;
  return {
    ifUndecided: one('決めないと'),
    situation: (sections.get('状況') ?? []).filter(Boolean).slice(0, 2),
    options,
    rec,
    links,
  };
}

// ---- 資料・画像の参照 ----

/**
 * viewerのURL（localhost:41783・ngrok・`/#SOL-N/…`・`/SOL-N/…`）を、直接のパス（`/SOL-N/…`）にする。
 * サブフォルダのファイルは`/#SOL-N/…`では開けないので、常に直接のパスにする。viewerのものでなければnull。
 */
export function viewerPathOf(url: string): string | null {
  const cleaned = url.trim().replace(/[)）」。、.,]+$/, '');
  const direct = /^\/(?:P-)?SOL-[1-9][0-9]*\/\S+$/;
  const hashed = /^\/?#((?:P-)?SOL-[1-9][0-9]*\/\S+)$/;
  if (direct.test(cleaned)) return cleaned;
  const h = hashed.exec(cleaned);
  if (h) return `/${h[1]}`;
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (!VIEWER_HOSTS.has(parsed.host)) return null;
  if (parsed.hash.length > 1 && /^#(?:P-)?SOL-/.test(parsed.hash))
    return `/${parsed.hash.slice(1)}`;
  const p = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  return direct.test(p) ? p : null;
}

type See = { name: string; src: string; tag?: string };
type Link = { label: string; href: string };

/** 資料のURLを、見る物（see＝画像・SVG・HTML）か、リンクに分ける */
export function classifyReference(label: string, url: string): { see?: See; link?: Link } {
  const viewer = viewerPathOf(url);
  if (viewer) {
    const resolved = resolveSource(viewer);
    const name = label || decodeURIComponent(viewer.split(/[?#]/)[0]?.split('/').pop() ?? viewer);
    if (resolved) return { see: { name, src: viewer } };
    return { link: { label: name, href: viewer } };
  }
  const cleaned = url.trim().replace(/[)）」。、.,]+$/, '');
  if (!/^https?:\/\/\S+$/.test(cleaned)) return {};
  const pr = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/.exec(cleaned);
  return { link: { label: label || (pr ? `PR #${pr[1]}` : cleaned), href: cleaned } };
}

const URL_RE = /https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'*+,;=%-]+/g;

// ---- issue番号 ----

export function issueNumberOf(item: Item, events: ItemEvent[]): number | null {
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
    const found = [...(source ?? '').matchAll(/SOL-(\d+)/g)];
    if (found.length) return Number(found[0]?.[1]);
  }
  return null;
}

function waitingSince(events: ItemEvent[]): number | null {
  const entered = [...events]
    .reverse()
    .find((e) => e.kind === 'status' && e.data?.to === 'needs_you');
  return entered?.at ?? null;
}

function cleanLabel(label: string): string {
  return label
    .replace(/\s*\(recommended\)\s*$/i, '')
    .replace(/[（(]推奨[）)]\s*$/, '')
    .trim();
}

// ---- itemからJSON ----

export interface BuildResult {
  files: { name: string; json: Record<string, unknown> }[];
  warnings: string[];
}

export function fileNameFor(owner: string, item: number, index: number): string {
  const safe = owner.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-');
  return `${safe}-${item}${index > 0 ? `-${index + 1}` : ''}.json`;
}

/** itemの最新のNeeds youのcommentの書式ブロック。書式が無ければnull、壊れていればwarnしてnull */
function blockOf(item: Item, events: ItemEvent[], warnings: string[]): DecisionBlock | null {
  const latest = [...events].reverse().find((e) => e.kind === 'commented' && e.data?.ask);
  if (!latest?.data?.text) return null;
  try {
    const block = parseDecisionBlock(latest.data.text);
    if (!block) return null;
    const decisions = item.question?.decisions ?? [];
    if (decisions.length !== 1) throw new Error('問いが複数あるitemには書式を使えません');
    const asked = decisions[0]?.replies.length ?? 0;
    if (block.options.length !== asked)
      throw new Error(
        `書式の選択肢（${block.options.length}）が、問いの選択肢（${asked}）と合いません`,
      );
    return block;
  } catch (error) {
    warnings.push(
      `item ${item.number}: 書式を読めませんでした（問いと選択肢の名前だけで作ります）: ${(error as Error).message}`,
    );
    return null;
  }
}

export function buildDecisionFiles(
  item: Item,
  events: ItemEvent[],
  issue: LinearIssue | undefined,
): BuildResult {
  const warnings: string[] = [];
  const owner = item.owner?.name ?? '持ち主不明';
  const no = issueNumberOf(item, events);
  const since = waitingSince(events);
  const block = blockOf(item, events, warnings);
  const decisions = item.question?.decisions ?? [];
  const files: BuildResult['files'] = [];

  decisions.forEach((dec, index) => {
    const names = dec.replies.map((r) => cleanLabel(r.label));
    const recIndex = block?.rec
      ? block.rec.option - 1
      : dec.replies.findIndex((r) => r.recommended);

    // 参照：書式の「資料」。書式が無ければ、質問文の中のURL
    const refs: { label: string; url: string }[] = block
      ? block.links.map((l) => ({ label: l.label, url: l.href }))
      : [...(item.question?.text ?? '').matchAll(URL_RE)].map((m) => ({ label: '', url: m[0] }));
    const see: See[] = [];
    const links: Link[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const classified = classifyReference(ref.label, ref.url);
      const key = classified.see?.src ?? classified.link?.href;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (classified.see) see.push(classified.see);
      if (classified.link) links.push(classified.link);
    }
    for (const l of item.links ?? [])
      if (l.pr?.url && !seen.has(l.pr.url)) {
        seen.add(l.pr.url);
        links.push({ label: `PR #${l.pr.number}`, href: l.pr.url });
      }

    const options = names.map((name, k) => {
      const b = block?.options[k];
      let image: string | undefined;
      if (b?.image) {
        const viewer = viewerPathOf(b.image);
        const resolved = viewer ? resolveSource(viewer) : null;
        if (viewer && resolved && resolved.kind !== 'html') image = viewer;
        else
          warnings.push(
            `item ${item.number}: 選択肢${k + 1}の画像を読めません（画像かSVGの/SOL-N/…だけ）: ${b.image}`,
          );
      }
      return {
        name: b?.name ?? name,
        desc: b?.desc || undefined,
        cons: b?.risk ? [b.risk] : undefined,
        image,
      };
    });

    const context = block?.situation.length
      ? block.situation
      : [item.question?.gist ?? ''].filter(Boolean);
    const json: Record<string, unknown> = {
      item: item.number,
      owner,
      issue: no === null ? undefined : { no: `SOL-${no}`, title: issue?.title, url: issue?.url },
      ask: dec.question,
      context: context.length ? context : undefined,
      ifUndecided: block?.ifUndecided,
      since: since === null ? undefined : new Date(since).toISOString(),
      see: see.length ? see : undefined,
      options,
      recommend:
        recIndex >= 0 ? { option: recIndex + 1, why: block?.rec?.why || undefined } : undefined,
      links: links.length ? links : undefined,
    };
    files.push({ name: fileNameFor(owner, item.number, index), json });
  });
  return { files, warnings };
}

/** itemの最新の、説明ブロックのあるcomment。説明が無ければnull、壊れていればErrorを投げる */
export function latestNote(events: ItemEvent[]): { block: NoteBlock; at: number } | null {
  for (const event of [...events].reverse()) {
    if (event.kind !== 'commented' || !event.data?.text) continue;
    const block = parseNoteBlock(event.data.text);
    if (block) return { block, at: event.at };
  }
  return null;
}

/** itemの説明から、notes/のJSONを作る。資料はviewerのパス・URLに直し、読めないものは警告して除く */
export function buildNoteFile(
  item: Item,
  events: ItemEvent[],
  issue: LinearIssue | undefined,
): { file: { name: string; json: Record<string, unknown> }; warnings: string[] } {
  const found = latestNote(events);
  if (!found) throw new Error(`item ${item.number}: 説明のcomment（説明: …）がありません`);
  const warnings: string[] = [];
  const { block } = found;
  const owner = item.owner?.name ?? '持ち主不明';
  const no = issueNumberOf(item, events);
  const see: See[] = [];
  const links: Link[] = [];
  const seen = new Set<string>();
  for (const ref of block.links) {
    const classified = classifyReference(ref.label, ref.href);
    const key = classified.see?.src ?? classified.link?.href;
    if (!key) {
      warnings.push(`item ${item.number}: 資料を読めません: ${ref.href}`);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    if (classified.see) see.push(classified.see);
    if (classified.link) links.push(classified.link);
  }
  let image: string | undefined;
  if (block.image) {
    const viewer = viewerPathOf(block.image);
    const resolved = viewer ? resolveSource(viewer) : null;
    if (viewer && resolved && resolved.kind !== 'html') image = viewer;
    else
      warnings.push(
        `item ${item.number}: 画像を読めません（画像かSVGの/SOL-N/…だけ）: ${block.image}`,
      );
  }
  const json: Record<string, unknown> = {
    item: item.number,
    owner,
    issue: no === null ? undefined : { no: `SOL-${no}`, title: issue?.title, url: issue?.url },
    title: block.title,
    points: block.points,
    image,
    since: new Date(found.at).toISOString(),
    see: see.length ? see : undefined,
    links: links.length ? links : undefined,
  };
  return { file: { name: fileNameFor(owner, item.number, 0), json }, warnings };
}

/** notes/に書く。同じ内容は書き直さない（画面の「更新あり」「既読」を無駄に動かさない）。検証に通らないものは書かない */
export function writeNotes(
  dir: string,
  built: { name: string; json: Record<string, unknown> }[],
): Pick<SyncReport, 'written' | 'unchanged' | 'skipped'> {
  const notes = path.join(dir, 'notes');
  mkdirSync(notes, { recursive: true });
  const report: Pick<SyncReport, 'written' | 'unchanged' | 'skipped'> = {
    written: [],
    unchanged: [],
    skipped: [],
  };
  for (const file of built) {
    const body = serialize(file.json);
    const checked = parseNote(body, file.name);
    if (!checked.ok) {
      report.skipped.push({ name: file.name, reason: checked.error });
      continue;
    }
    const target = path.join(notes, file.name);
    if (existsSync(target) && readFileSync(target, 'utf8') === body)
      report.unchanged.push(file.name);
    else {
      writeFileSync(target, body);
      report.written.push(file.name);
    }
  }
  return report;
}

/** 書く内容（キー順・整形を固定。undefinedは書かない）。同じ内容なら同じ文字列になる */
export function serialize(json: Record<string, unknown>): string {
  return `${JSON.stringify(json, null, 2)}\n`;
}

// ---- 置き場への反映 ----

export interface SyncReport {
  written: string[];
  unchanged: string[];
  moved: string[];
  skipped: { name: string; reason: string }[];
}

/**
 * decisions/ をNeeds youの今の姿にそろえる。
 * `active`＝今Needs youのitem番号の集合（それ以外のJSONはdone/へ移す。`owner`を指定したときは、そのbotのJSONだけ）。
 */
export function syncDirectory(
  dir: string,
  built: BuildResult['files'],
  active: Set<number>,
  onlyOwner?: string,
): SyncReport {
  const decisions = path.join(dir, 'decisions');
  const done = path.join(dir, 'done');
  mkdirSync(decisions, { recursive: true });
  const report: SyncReport = { written: [], unchanged: [], moved: [], skipped: [] };

  for (const file of built) {
    const checked = parseDecision(serialize(file.json), file.name);
    if (!checked.ok) {
      report.skipped.push({ name: file.name, reason: checked.error });
      continue;
    }
    const target = path.join(decisions, file.name);
    const body = serialize(file.json);
    if (existsSync(target) && readFileSync(target, 'utf8') === body)
      report.unchanged.push(file.name);
    else {
      writeFileSync(target, body);
      report.written.push(file.name);
    }
  }

  const keep = new Set(built.map((f) => f.name));
  for (const name of readdirSync(decisions)) {
    if (!name.endsWith('.json') || name.startsWith('.') || keep.has(name)) continue;
    let item: unknown;
    let owner: unknown;
    try {
      const parsed = JSON.parse(readFileSync(path.join(decisions, name), 'utf8')) as {
        item?: unknown;
        owner?: unknown;
      };
      item = parsed.item;
      owner = parsed.owner;
    } catch {
      continue; // 読めないfileは、勝手に動かさない（画面が「読めないfile」として出す）
    }
    if (typeof item !== 'number' || active.has(item)) continue;
    if (onlyOwner !== undefined && owner !== onlyOwner) continue;
    mkdirSync(done, { recursive: true });
    renameSync(path.join(decisions, name), path.join(done, name));
    report.moved.push(name);
  }
  return report;
}

// ---- 外部（orca・Linear） ----

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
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

export async function fetchLinear(
  numbers: readonly number[],
  apiKey: string,
): Promise<Map<number, LinearIssue>> {
  const query = `query { issues(first: 250, filter: { team: { key: { eq: "SOL" } }, number: { in: [${numbers.join(',')}] } }) { nodes { number title url } } }`;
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

/** keyは`bin/secret-run`の子processの中にだけある。取れなければ、標題なし（issue番号だけ）で作る */
async function loadLinear(
  numbers: number[],
  warnings: string[],
): Promise<Map<number, LinearIssue>> {
  if (!numbers.length) return new Map();
  try {
    const stdout = await run(path.join(REPO, 'bin/secret-run'), [
      '--',
      process.execPath,
      fileURLToPath(import.meta.url),
      'linear',
      ...numbers.map(String),
    ]);
    return new Map((JSON.parse(stdout) as LinearIssue[]).map((n) => [n.number, n]));
  } catch (error) {
    warnings.push(
      `Linearを取得できませんでした（issueの標題なしで作ります）: ${(error as Error).message}`,
    );
    return new Map();
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function outputDir(): Promise<string> {
  const resolved = JSON.parse(
    await run(path.join(REPO, 'bin/illustrate'), [
      'resolve',
      '--id',
      'P-SOL-15',
      '--file',
      'index.html',
    ]),
  ) as { absolutePath: string };
  return path.dirname(resolved.absolutePath);
}

/** `--item <番号[,番号…]>`：説明・資料のカード（notes/）を作る。決定カード（decisions/）には触れない */
async function mainNotes(numbers: number[]): Promise<void> {
  const shown = await Promise.all(
    numbers.map((n) =>
      orcaJson<{ item: Item; events: ItemEvent[] }>(['bot', 'item', 'show', String(n)]),
    ),
  );
  const warnings: string[] = [];
  const issueNumbers = [
    ...new Set(
      shown.map((e) => issueNumberOf(e.item, e.events)).filter((n): n is number => n !== null),
    ),
  ];
  const linear = await loadLinear(issueNumbers, warnings);
  const built: { name: string; json: Record<string, unknown> }[] = [];
  for (const { item, events } of shown) {
    const no = issueNumberOf(item, events);
    const result = buildNoteFile(item, events, no === null ? undefined : linear.get(no));
    built.push(result.file);
    warnings.push(...result.warnings);
  }
  const dir = arg('out') ?? (await outputDir());
  const report = writeNotes(dir, built);
  process.stdout.write(`${JSON.stringify({ out: dir, ...report, warnings })}\n`);
}

async function main(): Promise<void> {
  const itemArg = arg('item');
  if (itemArg !== undefined) {
    const numbers = itemArg.split(',').map((v) => Number(v.trim()));
    if (!numbers.length || !numbers.every((n) => Number.isSafeInteger(n) && n > 0))
      throw new Error('--item は正の整数（カンマ区切り可）です');
    return mainNotes(numbers);
  }
  const only = arg('bot');
  const bots = only
    ? [only]
    : (await orcaJson<{ bots: { name: string }[] }>(['bot', 'list'])).bots.map((b) => b.name);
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
  const shown = await Promise.all(
    numbers.map((n) =>
      orcaJson<{ item: Item; events: ItemEvent[] }>(['bot', 'item', 'show', String(n)]),
    ),
  );
  const warnings: string[] = [];
  const issueNumbers = [
    ...new Set(
      shown.map((e) => issueNumberOf(e.item, e.events)).filter((n): n is number => n !== null),
    ),
  ];
  const linear = await loadLinear(issueNumbers, warnings);
  const built: BuildResult['files'] = [];
  for (const { item, events } of shown) {
    if (item.status !== 'needs_you') continue;
    const no = issueNumberOf(item, events);
    const result = buildDecisionFiles(item, events, no === null ? undefined : linear.get(no));
    built.push(...result.files);
    warnings.push(...result.warnings);
  }
  const dir = arg('out') ?? (await outputDir());
  const report = syncDirectory(dir, built, new Set(numbers), only);
  process.stdout.write(`${JSON.stringify({ out: dir, ...report, warnings })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'linear') {
    // `secret-run -- node cockpit-sync.ts linear <番号...>`：keyを持つ子process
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
