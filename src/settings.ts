// 置き場所の設定。`~/.config/illustrate/config.json`（人が置く値）から読む。無い項目は既定値を使う。
// 既定値は、製品repo（sapilio）が使ってきたLocal State（`~/Development/sapilio-local-state`）の置き場と同じ。

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { readJsonFile } from './platform.ts';
import { DATA_MOUNTS, type DataRoots } from './path-policy.ts';

const DEFAULT_PORT = 41783;

/** config.jsonの中身。どの項目も省略できる */
interface SettingsFile {
  /** 共有ドライブの`Shared drives/Sapilio/Engineering`の絶対path */
  engineeringRoot?: string;
  port?: number;
  /** runtimeとprocessの記録の置き場 */
  stateDir?: string;
  /** `/data/pipeline`・`/data/shorts`・`/data/issues`の元の置き場 */
  dataRoots?: Partial<Record<string, string>>;
  /** issueのタイトルをLinearから取るときに、keyを渡してくれるcommand（`bin/secret-run`）。無ければタイトルは出ない */
  secretRun?: string;
  /** 外部公開のtunnel（ngrok）。公開しないなら無い */
  tunnel?: { domain: string; trafficPolicy: unknown };
}

export interface Settings {
  configFile: string;
  engineeringRoot: string | undefined;
  port: number;
  stateDir: string;
  dataRoots: DataRoots;
  secretRun: string;
  tunnel: SettingsFile['tunnel'];
}

/** 共有ドライブのEngineeringを、同期folderの置き場から探す（設定が無いときの既定） */
function findEngineeringRoot(home: string): string | undefined {
  const cloud = path.join(home, 'Library', 'CloudStorage');
  if (!existsSync(cloud)) return undefined;
  for (const entry of readdirSync(cloud)) {
    if (!entry.startsWith('GoogleDrive-')) continue;
    const candidate = path.join(cloud, entry, 'Shared drives', 'Sapilio', 'Engineering');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || homedir();
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'illustrate', 'config.json');
}

export function readSettingsFile(env: NodeJS.ProcessEnv = process.env): SettingsFile {
  return readJsonFile<SettingsFile>(configFilePath(env), 'illustrate config') ?? {};
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const home = env.HOME || homedir();
  const file = readSettingsFile(env);
  const localState = path.join(home, 'Development', 'sapilio-local-state');
  return {
    configFile: configFilePath(env),
    engineeringRoot: file.engineeringRoot ?? findEngineeringRoot(home),
    port: file.port ?? DEFAULT_PORT,
    stateDir: file.stateDir ?? path.join(localState, 'state', 'services', 'illustrate'),
    dataRoots: Object.fromEntries(
      DATA_MOUNTS.map((mount) => [
        mount,
        file.dataRoots?.[mount] ?? path.join(localState, 'data', mount),
      ]),
    ),
    secretRun: file.secretRun ?? '',
    tunnel: file.tunnel,
  };
}
