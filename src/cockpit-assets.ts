// 決定カードが指す資料（see・画像のfile）の更新時刻の一覧。
// runtime directoryへcopyされ、scan-worker.tsから使われるので、標準moduleと同じdirectoryのfileだけをimportする。
//
// 共有ドライブのfsは遅いので、このscannerはworker threadの中で走らせ、mainは前回の結果を即答する（scan-service.ts）。
// カードのJSONは、大きさ・更新時刻が変わったときだけ読み直す。資料のfileは、走査のたびにstatする
// （同じURLを指す複数のカードは、1回だけ）。

import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import {
  decisionsDirectory,
  listDecisionFiles,
  listNoteFiles,
  notesDirectory,
} from './cockpit-folder.ts';
import { parseDecision, parseNote } from './cockpit-model.js';
import { resolveServedFile, servedFileFromRequestUrl } from './path-policy.ts';

/** カードのfile名（説明・資料のカードは`notes/<file名>`） → 資料のURL → 更新時刻（epoch ms。無い・読めないfileはnull） */
export type CardAssets = Record<string, Record<string, number | null>>;

/** カードが指す資料のURL（see・サムネイル・選択肢の画像）。重複は除く */
export function assetUrlsOf(source: string, fileName: string, note = false): string[] {
  const parsed = note ? parseNote(source, fileName) : parseDecision(source, fileName);
  if (!parsed.ok) return [];
  const urls = new Set<string>();
  for (const entry of parsed.card.see) {
    urls.add(entry.url);
    if (entry.thumb) urls.add(entry.thumb.url);
  }
  for (const option of parsed.card.options) if (option.image) urls.add(option.image.url);
  if ('image' in parsed.card && parsed.card.image) urls.add(parsed.card.image.url);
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
      const result: CardAssets = {};
      const live = new Set<string>();
      const mtimes = new Map<string, number | null>();
      for (const note of [false, true]) {
        const directory = note
          ? notesDirectory(engineeringRoot)
          : decisionsDirectory(engineeringRoot);
        if (!directory) continue;
        const files = note ? listNoteFiles(engineeringRoot) : listDecisionFiles(engineeringRoot);
        for (const file of files) {
          const name = note ? `notes/${file.name}` : file.name;
          live.add(name);
          const key = `${file.size}:${file.mtimeMs}`;
          let entry = cache.get(name);
          if (!entry || entry.key !== key) {
            let urls: string[] = [];
            try {
              urls = assetUrlsOf(
                readFileSync(path.join(directory, file.name), 'utf8'),
                file.name,
                note,
              );
            } catch {
              // 読む間に消えた・読めないfileは、資料なしとして扱う
            }
            entry = { key, urls };
            cache.set(name, entry);
          }
          const assets: Record<string, number | null> = {};
          for (const url of entry.urls) {
            if (!mtimes.has(url)) mtimes.set(url, mtimeOf(url));
            assets[url] = mtimes.get(url) ?? null;
          }
          result[name] = assets;
        }
      }
      for (const name of [...cache.keys()]) if (!live.has(name)) cache.delete(name);
      return result;
    },
  };
}
