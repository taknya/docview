// 決定カードが指す資料（see・画像のfile）の更新時刻の一覧。
// runtime directoryへcopyされ、scan-worker.tsから使われるので、標準moduleと同じdirectoryのfileだけをimportする。
//
// 共有ドライブのfsは遅いので、このscannerはworker threadの中で走らせ、mainは前回の結果を即答する（scan-service.ts）。
// カードのJSONは、大きさ・更新時刻が変わったときだけ読み直す。資料のfileは、走査のたびにstatする
// （同じURLを指す複数のカードは、1回だけ）。

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { decisionsDirectory, listDecisionFiles } from './cockpit-folder.ts';
import { parseDecision } from './cockpit-model.js';
import { resolveServedFile, servedFileFromRequestUrl } from './path-policy.ts';

/** カードのfile名 → 資料のURL → 更新時刻（epoch ms。無い・読めないfileはnull） */
export type CardAssets = Record<string, Record<string, number | null>>;

/** カードが指す資料のURL（see・サムネイル・選択肢の画像）。重複は除く */
export function assetUrlsOf(source: string, fileName: string): string[] {
  const parsed = parseDecision(source, fileName);
  if (!parsed.ok) return [];
  const urls = new Set<string>();
  for (const entry of parsed.card.see) {
    urls.add(entry.url);
    if (entry.thumb) urls.add(entry.thumb.url);
  }
  for (const option of parsed.card.options) if (option.image) urls.add(option.image.url);
  return [...urls];
}

export function createAssetScanner(options: { engineeringRoot: string }) {
  const { engineeringRoot } = options;
  const cache = new Map<string, { key: string; urls: string[] }>();

  function mtimeOf(url: string): number | null {
    const requested = servedFileFromRequestUrl(url.split(/[?#]/)[0]);
    if (!requested) return null;
    try {
      const file = resolveServedFile({
        engineeringRoot,
        id: requested.id,
        relativeFile: requested.relativeFile,
      });
      return Math.floor(statSync(file.absolutePath).mtimeMs);
    } catch {
      return null;
    }
  }

  return {
    scan(): CardAssets {
      const directory = decisionsDirectory(engineeringRoot);
      if (!directory) return {};
      const files = listDecisionFiles(engineeringRoot);
      const live = new Set(files.map((file) => file.name));
      for (const name of [...cache.keys()]) if (!live.has(name)) cache.delete(name);
      const mtimes = new Map<string, number | null>();
      const result: CardAssets = {};
      for (const file of files) {
        const key = `${file.size}:${file.mtimeMs}`;
        let entry = cache.get(file.name);
        if (!entry || entry.key !== key) {
          let urls: string[] = [];
          try {
            urls = assetUrlsOf(readFileSync(path.join(directory, file.name), 'utf8'), file.name);
          } catch {
            // 読む間に消えた・読めないfileは、資料なしとして扱う
          }
          entry = { key, urls };
          cache.set(file.name, entry);
        }
        const assets: Record<string, number | null> = {};
        for (const url of entry.urls) {
          if (!mtimes.has(url)) mtimes.set(url, mtimeOf(url));
          assets[url] = mtimes.get(url) ?? null;
        }
        result[file.name] = assets;
      }
      return result;
    },
  };
}
