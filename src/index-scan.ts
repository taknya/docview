// Docviewの図解の一覧。共有ドライブの置き場（設定のnamespaces）以下のHTMLを、更新が新しい順に返す。
// runtime directoryへcopyされ、runtime-server.tsから単独で読まれるので、path-policy.tsと標準moduleだけをimportする。

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

import { markdownTitle } from './markdown.ts';
import {
  isHtmlExtension,
  isMarkdownExtension,
  isServableName,
  servedNamespaces,
} from './path-policy.ts';

export interface IllustrationEntry {
  id: string;
  /** 識別子のdirectoryからの相対path（`/`区切り） */
  file: string;
  /** 更新時刻（epoch ms） */
  mtime: number;
  /** HTMLの`<title>`。旧の箱は直近に更新したものだけ読む */
  title?: string;
  /**
   * 資料の箱（Reports）だけ：箱であること。箱の直下の資料（.html・.md）1本が1つの要素になり、
   * `refs`（`docview:ref`の値＝関係する仕事）と`boxTitle`（箱の題）は箱の`index.html`のもの。
   * `index.html`が無い箱は、`refs`は各資料自身の`docview:ref`、`boxTitle`は無し
   */
  kind?: 'doc';
  refs?: string[];
  boxTitle?: string;
}

/** 題名を同時に読むfileの数 */
const TITLE_CONCURRENCY = 4;
/** 題名を読む範囲。共有ドライブの古いfileは開くたびに取り寄せて1個1秒以上かかるので、直近のものに絞る */
const TITLE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
/** 題名のcacheの形式の版。合わなければ捨てて読み直す */
const HEAD_CACHE_VERSION = 1;
/** 読み終わりが続く間、cacheをまとめて書く間隔 */
const HEAD_CACHE_FLUSH_MS = 3000;
const TITLE_READ_BYTES = 4096;
/** .mdは、先頭の見出しまでに前書きが入ることがあるので多めに読む */
const MARKDOWN_READ_BYTES = 16384;
const TITLE_PATTERN = /<title[^>]*>([\s\S]*?)<\/title>/i;
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

function decode(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity);
}

interface Head {
  title: string | undefined;
  refs: string[];
}

/** 先頭`TITLE_READ_BYTES`から題名と`docview:ref`を読む。共有ドライブでは、手元に無いfileだと取り寄せを待つ */
async function readHead(absolutePath: string): Promise<Head> {
  let handle;
  try {
    handle = await open(absolutePath, 'r');
    const markdown = isMarkdownExtension(path.extname(absolutePath).toLowerCase());
    const size = markdown ? MARKDOWN_READ_BYTES : TITLE_READ_BYTES;
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    const head = buffer.subarray(0, bytesRead).toString('utf8');
    if (markdown) return { title: markdownTitle(head), refs: [] };
    const title = decode(TITLE_PATTERN.exec(head)?.[1] ?? '').replace(/\s+/g, ' ').trim();
    const refs: string[] = [];
    for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
      if (!/\bname\s*=\s*["']docview:ref["']/i.test(tag)) continue;
      const content = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(tag);
      const ref = decode(content?.[1] ?? content?.[2] ?? '').trim();
      if (ref) refs.push(ref);
    }
    return { title: title || undefined, refs };
  } catch {
    return { title: undefined, refs: [] };
  } finally {
    await handle?.close();
  }
}

interface CachedHead {
  mtimeMs: number;
  size: number;
  head: Head;
}

function isHead(value: unknown): value is Head {
  if (typeof value !== 'object' || value === null) return false;
  const { title, refs } = value as Record<string, unknown>;
  return (
    (title === undefined || typeof title === 'string') &&
    Array.isArray(refs) &&
    refs.every((ref) => typeof ref === 'string')
  );
}

/** cache fileを読む。無い・壊れている・版が違うときは、エラーにせず空から始める */
function loadHeadCache(file: string): Map<string, { stamp: string; head: Head }> {
  const loaded = new Map<string, { stamp: string; head: Head }>();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: unknown;
      files?: Record<string, Partial<CachedHead>>;
    };
    if (parsed.version !== HEAD_CACHE_VERSION || typeof parsed.files !== 'object' || !parsed.files) {
      return loaded;
    }
    for (const [absolute, entry] of Object.entries(parsed.files)) {
      if (
        typeof entry?.mtimeMs === 'number' &&
        typeof entry.size === 'number' &&
        isHead(entry.head)
      ) {
        loaded.set(absolute, {
          stamp: `${entry.mtimeMs}:${entry.size}`,
          head: { title: entry.head.title, refs: entry.head.refs },
        });
      }
    }
  } catch {
    return new Map();
  }
  return loaded;
}

function* htmlFiles(
  directory: string,
  prefix: string,
): Generator<{ file: string; absolute: string }> {
  let children;
  try {
    children = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const child of children) {
    if (!isServableName(child.name) || child.isSymbolicLink()) continue;
    const relative = prefix ? `${prefix}/${child.name}` : child.name;
    const absolute = path.join(directory, child.name);
    // 一覧に出すのは箱の直下の資料だけ。サブフォルダの中は部品（書き出し用の台紙など）なので出さない（URLでは開ける）
    if (child.isDirectory()) continue;
    else if (child.isFile() && isHtmlExtension(path.extname(child.name).toLowerCase())) {
      yield { file: relative, absolute };
    }
  }
}

/** 資料の箱の直下の資料（.html・.md）。サブフォルダの中は部品なので出さない */
function* docFiles(directory: string): Generator<{ file: string; absolute: string }> {
  let children;
  try {
    children = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const child of children) {
    if (!isServableName(child.name) || child.isSymbolicLink() || !child.isFile()) continue;
    const extension = path.extname(child.name).toLowerCase();
    if (isHtmlExtension(extension) || isMarkdownExtension(extension)) {
      yield { file: child.name, absolute: path.join(directory, child.name) };
    }
  }
}

/**
 * 一覧を作る。題名は`更新時刻・大きさ`が同じ間は読み直さずmemoryに持つ。
 * 題名は裏で読み、`list()`は待たない（共有ドライブの手元に無いfileは、読むのに1個1秒以上かかる）。
 * 読めた題名は、次の`list()`から入る。
 */
export function createIllustrationIndex({
  engineeringRoot,
  now = Date.now,
  cacheFile,
}: {
  engineeringRoot: string;
  now?: () => number;
  /** 読んだ題・refsを残すfile（stateDirの中）。無ければ残さない */
  cacheFile?: string;
}): { list(): IllustrationEntry[]; settled(): Promise<void> } {
  const titles = cacheFile
    ? loadHeadCache(cacheFile)
    : new Map<string, { stamp: string; head: Head }>();
  /** 直近のlist()で見えたpath。cacheを書くとき、無くなったpathをここで落とす */
  let seen = new Set<string>();
  let dirty = false;
  let flushTimer: NodeJS.Timeout | undefined;
  /** rank：資料の箱0・旧の箱1。同じrankでは更新が新しい順 */
  const waiting: { absolute: string; stamp: string; rank: number; mtime: number }[] = [];
  const reading = new Set<string>();
  let workers = 0;
  let idle: (() => void)[] = [];

  function flush(): void {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    if (!cacheFile || !dirty) return;
    dirty = false;
    const files: Record<string, CachedHead> = {};
    for (const [absolute, { stamp, head }] of titles) {
      if (!seen.has(absolute)) continue;
      const [mtimeMs, size] = stamp.split(':').map(Number);
      files[absolute] = { mtimeMs: mtimeMs ?? 0, size: size ?? 0, head };
    }
    try {
      mkdirSync(path.dirname(cacheFile), { recursive: true });
      const temporary = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ version: HEAD_CACHE_VERSION, files }));
      renameSync(temporary, cacheFile);
    } catch {
      // 書けなくても一覧は動く。次の読み終わりでまた書く
      dirty = true;
    }
  }

  function pump(): void {
    waiting.sort((a, b) => a.rank - b.rank || b.mtime - a.mtime);
    while (workers < TITLE_CONCURRENCY && waiting.length > 0) {
      const job = waiting.shift();
      if (!job) break;
      workers += 1;
      void readHead(job.absolute).then((head) => {
        titles.set(job.absolute, { stamp: job.stamp, head });
        dirty = true;
        flushTimer ??= setTimeout(flush, HEAD_CACHE_FLUSH_MS);
        flushTimer.unref();
        reading.delete(`${job.absolute}:${job.stamp}`);
        workers -= 1;
        pump();
        if (workers === 0 && waiting.length === 0) {
          flush();
          for (const resolve of idle) resolve();
          idle = [];
        }
      });
    }
  }

  function wanted(
    absolute: string,
    stamp: string,
    rank: number,
    mtime: number,
  ): Head | undefined {
    const cached = titles.get(absolute);
    if (cached?.stamp === stamp) return cached.head;
    const token = `${absolute}:${stamp}`;
    if (!reading.has(token)) {
      reading.add(token);
      // 資料の箱を先に、新しい更新の順（作った直後に題が出るように）。旧の箱は後
      waiting.push({ absolute, stamp, rank, mtime });
      pump();
    }
    // 書き直された直後は、読み直しが終わるまで前の題名を出す
    return cached?.head;
  }

  return {
    list() {
      const root = realpathSync(path.resolve(engineeringRoot));
      const entries: IllustrationEntry[] = [];
      const nextSeen = new Set<string>();
      const namespaces = servedNamespaces();
      // 資料のIDが新旧の名前の両方にあれば、先の（新しい名前の）箱だけを出す
      const seenDocs = new Set<string>();
      for (const { directory } of namespaces) {
        let ids: string[];
        try {
          ids = readdirSync(path.join(root, directory));
        } catch {
          continue;
        }
        for (const id of ids) {
          const namespace = namespaces.find(
            (candidate) => candidate.directory === directory && candidate.pattern.test(id),
          );
          if (!namespace) continue;
          const idDirectory = path.join(root, directory, id);
          let stats;
          try {
            stats = lstatSync(idDirectory);
          } catch {
            continue;
          }
          if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
          if (namespace.kind === 'doc') {
            if (seenDocs.has(id)) continue;
            // 資料の箱：直下の資料1本が1つの要素。更新時刻は資料ごと。
            // 箱の題・関係は`index.html`があればそのもの（箱の全資料に付く）。無ければ、各資料自身の`docview:ref`
            const files = [...docFiles(idDirectory)];
            if (files.length === 0) continue;
            seenDocs.add(id);
            const index = files.find((candidate) => candidate.file === 'index.html');
            let indexHead: Head | undefined;
            if (index) {
              try {
                const indexStats = lstatSync(index.absolute);
                indexHead = wanted(
                  index.absolute,
                  `${indexStats.mtimeMs}:${indexStats.size}`,
                  0,
                  indexStats.mtimeMs,
                );
                nextSeen.add(index.absolute);
              } catch {
                // 読めないindex.htmlは無いものとして扱う
              }
            }
            for (const { file, absolute } of files) {
              let fileStats;
              try {
                fileStats = lstatSync(absolute);
              } catch {
                continue;
              }
              const head =
                file === 'index.html'
                  ? indexHead
                  : wanted(absolute, `${fileStats.mtimeMs}:${fileStats.size}`, 0, fileStats.mtimeMs);
              nextSeen.add(absolute);
              const refs = index ? indexHead?.refs : head?.refs;
              entries.push({
                id,
                file,
                mtime: Math.floor(fileStats.mtimeMs),
                kind: 'doc',
                ...(head?.title ? { title: head.title } : {}),
                ...(indexHead?.title ? { boxTitle: indexHead.title } : {}),
                ...(refs?.length ? { refs } : {}),
              });
            }
            continue;
          }
          for (const { file, absolute } of htmlFiles(idDirectory, '')) {
            let fileStats;
            try {
              fileStats = lstatSync(absolute);
            } catch {
              continue;
            }
            const entry: IllustrationEntry = { id, file, mtime: Math.floor(fileStats.mtimeMs) };
            if (now() - fileStats.mtimeMs <= TITLE_WINDOW_MS) {
              const title = wanted(
                absolute,
                `${fileStats.mtimeMs}:${fileStats.size}`,
                1,
                fileStats.mtimeMs,
              )?.title;
              nextSeen.add(absolute);
              if (title) entry.title = title;
            }
            entries.push(entry);
          }
        }
      }
      seen = nextSeen;
      return entries.sort(
        (a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id) || a.file.localeCompare(b.file),
      );
    },
    /** 裏の題名の読み込みが終わるまで待つ（testが使う） */
    settled() {
      if (workers === 0 && waiting.length === 0) return Promise.resolve();
      return new Promise<void>((resolve) => idle.push(resolve));
    },
  };
}
