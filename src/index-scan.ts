// Illustrateの図解の一覧。共有ドライブの置き場（設定のnamespaces）以下のHTMLを、更新が新しい順に返す。
// runtime directoryへcopyされ、runtime-server.tsから単独で読まれるので、path-policy.tsと標準moduleだけをimportする。

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

import { isHtmlExtension, isServableName, servedNamespaces } from './path-policy.ts';

export interface IllustrationEntry {
  id: string;
  /** 識別子のdirectoryからの相対path（`/`区切り） */
  file: string;
  /** 更新時刻（epoch ms） */
  mtime: number;
  /** HTMLの`<title>`。直近に更新したものだけ読む */
  title?: string;
}

/** 題名を同時に読むfileの数 */
const TITLE_CONCURRENCY = 4;
/** 題名を読む範囲。共有ドライブの古いfileは開くたびに取り寄せて1個1秒以上かかるので、直近のものに絞る */
const TITLE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const TITLE_READ_BYTES = 2048;
const TITLE_PATTERN = /<title[^>]*>([\s\S]*?)<\/title>/i;
const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
};

/** 先頭`TITLE_READ_BYTES`から題名を読む。共有ドライブでは、手元に無いfileだと取り寄せを待つ */
async function readTitle(absolutePath: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await open(absolutePath, 'r');
    const buffer = Buffer.alloc(TITLE_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TITLE_READ_BYTES, 0);
    const match = TITLE_PATTERN.exec(buffer.subarray(0, bytesRead).toString('utf8'));
    const title = (match?.[1] ?? '')
      .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity)
      .replace(/\s+/g, ' ')
      .trim();
    return title || undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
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
    if (child.isDirectory()) yield* htmlFiles(absolute, relative);
    else if (child.isFile() && isHtmlExtension(path.extname(child.name).toLowerCase())) {
      yield { file: relative, absolute };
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
}: {
  engineeringRoot: string;
  now?: () => number;
}): { list(): IllustrationEntry[]; settled(): Promise<void> } {
  const titles = new Map<string, { stamp: string; title: string | undefined }>();
  const waiting: { absolute: string; stamp: string }[] = [];
  const reading = new Set<string>();
  let workers = 0;
  let idle: (() => void)[] = [];

  function pump(): void {
    while (workers < TITLE_CONCURRENCY && waiting.length > 0) {
      const job = waiting.shift();
      if (!job) break;
      workers += 1;
      void readTitle(job.absolute).then((title) => {
        titles.set(job.absolute, { stamp: job.stamp, title });
        reading.delete(`${job.absolute}:${job.stamp}`);
        workers -= 1;
        pump();
        if (workers === 0 && waiting.length === 0) {
          for (const resolve of idle) resolve();
          idle = [];
        }
      });
    }
  }

  function wanted(absolute: string, stamp: string): string | undefined {
    const cached = titles.get(absolute);
    if (cached?.stamp === stamp) return cached.title;
    const token = `${absolute}:${stamp}`;
    if (!reading.has(token)) {
      reading.add(token);
      waiting.push({ absolute, stamp });
      pump();
    }
    // 書き直された直後は、読み直しが終わるまで前の題名を出す
    return cached?.title;
  }

  return {
    list() {
      const root = realpathSync(path.resolve(engineeringRoot));
      const entries: IllustrationEntry[] = [];
      const namespaces = servedNamespaces();
      for (const { directory } of namespaces) {
        let ids: string[];
        try {
          ids = readdirSync(path.join(root, directory));
        } catch {
          continue;
        }
        for (const id of ids) {
          const namespace = namespaces.find((candidate) => candidate.pattern.test(id));
          if (namespace?.directory !== directory) continue;
          const idDirectory = path.join(root, directory, id);
          let stats;
          try {
            stats = lstatSync(idDirectory);
          } catch {
            continue;
          }
          if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
          for (const { file, absolute } of htmlFiles(idDirectory, '')) {
            let fileStats;
            try {
              fileStats = lstatSync(absolute);
            } catch {
              continue;
            }
            const entry: IllustrationEntry = { id, file, mtime: Math.floor(fileStats.mtimeMs) };
            if (now() - fileStats.mtimeMs <= TITLE_WINDOW_MS) {
              const title = wanted(absolute, `${fileStats.mtimeMs}:${fileStats.size}`);
              if (title) entry.title = title;
            }
            entries.push(entry);
          }
        }
      }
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
