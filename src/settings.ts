// 設定。`~/.config/illustrate/config.json`（人が置く値）から読む。この道具は特定のproductの値を持たない。
// 必須のkeyが無いときは、足りないkeyの名前を挙げて止まる。keyの一覧と例は`AGENTS.md`。

import { homedir } from 'node:os';
import path from 'node:path';

import { readJsonFile } from './platform.ts';
import type { DataRoots, Namespace } from './path-policy.ts';

const DEFAULT_PORT = 41783;

/** config.jsonの中身 */
interface SettingsFile {
  /** 必須。共有フォルダ（HTMLの置き場の根）の絶対path。symlinkでない実directory */
  engineeringRoot?: string;
  /** 必須。配信する識別子の種類（接頭辞・置き場のdirectory・issueかproject） */
  namespaces?: Namespace[];
  /** issueのタイトルをLinearから引くときのteam key。無ければタイトルは出ず、番号だけで動く */
  linearTeam?: string;
  port?: number;
  /** runtimeとprocessの記録の置き場。既定は`$XDG_STATE_HOME/illustrate`（無ければ`~/.local/state/illustrate`） */
  stateDir?: string;
  /** `/data/<置き場>/…`で配る、元の置き場の入口（symlinkでよい）。置き場の名前 → 絶対path */
  dataRoots?: DataRoots;
  /** issueのタイトルをLinearから取るときに、keyを環境に入れてcommandを動かす実行file。無ければ`LINEAR_API_KEY`だけを使う */
  secretRun?: string;
  /** 外部公開のtunnel（ngrok）。公開しないなら無い */
  tunnel?: { domain: string; trafficPolicy: unknown };
}

export interface Settings {
  configFile: string;
  engineeringRoot: string | undefined;
  namespaces: Namespace[] | undefined;
  linearTeam: string;
  port: number;
  stateDir: string;
  dataRoots: DataRoots;
  secretRun: string;
  tunnel: SettingsFile['tunnel'];
}

export const REQUIRED_KEYS = ['engineeringRoot', 'namespaces'] as const;

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || homedir();
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'illustrate', 'config.json');
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const home = env.HOME || homedir();
  const configFile = configFilePath(env);
  const file = readJsonFile<SettingsFile>(configFile, 'illustrate config') ?? {};
  return {
    configFile,
    engineeringRoot: file.engineeringRoot,
    namespaces: file.namespaces,
    linearTeam: file.linearTeam ?? '',
    port: file.port ?? DEFAULT_PORT,
    stateDir:
      file.stateDir ??
      path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'illustrate'),
    dataRoots: file.dataRoots ?? {},
    secretRun: file.secretRun ?? '',
    tunnel: file.tunnel,
  };
}

/** 必須のkeyが足りないとき、足りないkeyを挙げて投げる */
export function assertRequired(settings: Settings): void {
  const missing = REQUIRED_KEYS.filter((key) => {
    const value = settings[key];
    return !value || (Array.isArray(value) && value.length === 0);
  });
  if (missing.length > 0) {
    throw new Error(
      `設定に必須のkeyがありません: ${missing.join(', ')}（${settings.configFile}。keyの一覧と例はAGENTS.md）`,
    );
  }
}
