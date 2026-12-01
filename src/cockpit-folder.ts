// コックピットの置き場（`Projects/P-SOL-15/decisions/`）の一覧（manifest）。
// runtime directoryへcopyされ、runtime-server.tsから単独で読まれるので、nodeの標準module以外をimportしない。

import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const COCKPIT_PROJECT = 'P-SOL-15';
export const DECISIONS_DIRECTORY = 'decisions';

export interface ManifestFile {
  name: string;
  size: number;
  mtimeMs: number;
}

/** decisions/の実path。置き場が無ければnull */
export function decisionsDirectory(engineeringRoot: string): string | null {
  try {
    const root = realpathSync(path.resolve(engineeringRoot));
    const directory = path.join(root, 'Projects', COCKPIT_PROJECT, DECISIONS_DIRECTORY);
    return lstatSync(directory).isDirectory() ? directory : null;
  } catch {
    return null;
  }
}

/**
 * decisions/の中の、決定カードのJSON（`*.json`）の名前・大きさ・更新時刻。
 * 隠しfile・symlink・directoryは含めない。置き場が無ければ空。
 */
export function listDecisionFiles(engineeringRoot: string): ManifestFile[] {
  const directory = decisionsDirectory(engineeringRoot);
  if (!directory) return [];
  const files: ManifestFile[] = [];
  for (const name of readdirSync(directory)) {
    if (name.startsWith('.') || !name.toLowerCase().endsWith('.json')) continue;
    try {
      const stats = lstatSync(path.join(directory, name));
      if (!stats.isFile()) continue;
      files.push({ name, size: stats.size, mtimeMs: Math.floor(stats.mtimeMs) });
    } catch {
      // 読む間に消えたfileは、無いものとして扱う
    }
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}
