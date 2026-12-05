// macOSのlaunchdへの登録。`launchctl bootstrap` / `bootout` / `kickstart` / `print`だけを使う（古いload/unloadは使わない）。
// 登録するのは3つ：server（常駐）・check（60秒ごとに応答を見る）・tunnel（外部公開のとき）。
// plistは`~/Library/LaunchAgents/`に置き、ログイン中のユーザーのdomain（`gui/<uid>`）に載せる。

import { existsSync, mkdirSync, renameSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defaultRunner, type Runner } from './platform.ts';

export const LABELS = {
  server: 'io.github.taknya.docview',
  check: 'io.github.taknya.docview.check',
  tunnel: 'io.github.taknya.docview.tunnel',
} as const;

export type JobName = keyof typeof LABELS;

/** この版のCLIの入口。plistは、これを`node`で動かす */
const CLI_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.ts');

export interface JobSpec {
  /** `docview`の引数（例：`['serve']`） */
  command: string[];
  /** 落ちたらすぐ起こし直す */
  keepAlive?: boolean;
  /** 起動の間隔（秒）。指定すると、その間隔で動かして終わる */
  startInterval?: number;
  /** 起こし直しの最短の間隔（秒） */
  throttle?: number;
  /** stdout・stderrの出し先 */
  log: string;
  /** Driveのオンラインのみのfile（dataless）を、読むときにダウンロードさせる（既定ではlaunchdのjobは読めず、EDEADLKになる） */
  materializeDataless?: boolean;
}

export interface JobInfo {
  installed: boolean;
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExit: string | null;
}

const escapeXml = (text: string): string =>
  text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** launchdのjobは環境が最小なので、動かすのに要るPATHなどを明示する */
function jobEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const home = env.HOME || homedir();
  const searchPath = [
    path.dirname(process.execPath),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return {
    HOME: home,
    PATH: [...new Set(searchPath)].join(':'),
    ...(env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME } : {}),
    ...(env.XDG_STATE_HOME ? { XDG_STATE_HOME: env.XDG_STATE_HOME } : {}),
  };
}

export function renderPlist(job: JobName, spec: JobSpec, env: NodeJS.ProcessEnv): string {
  const strings = (items: string[]) =>
    items.map((item) => `    <string>${escapeXml(item)}</string>`).join('\n');
  const environment = Object.entries(jobEnvironment(env))
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABELS[job]}</string>
  <key>ProgramArguments</key>
  <array>
${strings([process.execPath, CLI_FILE, ...spec.command])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
${spec.materializeDataless ? '  <key>MaterializeDatalessFiles</key>\n  <true/>\n' : ''}  <key>RunAtLoad</key>
  <true/>
${spec.keepAlive ? '  <key>KeepAlive</key>\n  <true/>\n' : ''}${
    spec.startInterval ? `  <key>StartInterval</key>\n  <integer>${spec.startInterval}</integer>\n` : ''
  }${spec.throttle ? `  <key>ThrottleInterval</key>\n  <integer>${spec.throttle}</integer>\n` : ''}  <key>ExitTimeOut</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(spec.log)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(spec.log)}</string>
</dict>
</plist>
`;
}

export function createLaunchd(
  runner: Runner = defaultRunner,
  env: NodeJS.ProcessEnv = process.env,
) {
  const agentsDirectory = path.join(env.HOME || homedir(), 'Library', 'LaunchAgents');
  const plistPath = (job: JobName) => path.join(agentsDirectory, `${LABELS[job]}.plist`);
  const domain = () => `gui/${process.getuid?.() ?? 0}`;
  const target = (job: JobName) => `${domain()}/${LABELS[job]}`;

  function launchctl(args: string[]) {
    if (process.platform !== 'darwin') throw new Error('launchdで動かせるのはmacOSだけです');
    return runner.run('/bin/launchctl', args);
  }

  function info(job: JobName): JobInfo {
    const installed = existsSync(plistPath(job));
    const result = launchctl(['print', target(job)]);
    if (result.status !== 0) {
      return { installed, loaded: false, running: false, pid: null, lastExit: null };
    }
    const pid = result.stdout.match(/^\s*pid = (\d+)/mu)?.[1];
    const state = result.stdout.match(/^\s*state = (\w+)/mu)?.[1];
    const lastExit = result.stdout.match(/^\s*last exit code = (.+)$/mu)?.[1]?.trim();
    return {
      installed,
      loaded: true,
      running: state === 'running',
      pid: pid ? Number(pid) : null,
      lastExit: lastExit ?? null,
    };
  }

  /** plistを書く。内容が変わったときだけtrue */
  function write(job: JobName, spec: JobSpec): boolean {
    const file = plistPath(job);
    const content = renderPlist(job, spec, env);
    if (existsSync(file) && readFileSync(file, 'utf8') === content) return false;
    mkdirSync(agentsDirectory, { recursive: true });
    mkdirSync(path.dirname(spec.log), { recursive: true, mode: 0o700 });
    const temporary = `${file}.tmp-${process.pid}`;
    writeFileSync(temporary, content, { mode: 0o644 });
    renameSync(temporary, file);
    return true;
  }

  /** `bootstrap`。bootout直後はI/O errorで断られることがあるので、少し待って繰り返す */
  async function load(job: JobName): Promise<void> {
    let message = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (info(job).loaded) return;
      const result = launchctl(['bootstrap', domain(), plistPath(job)]);
      if (result.status === 0) return;
      message = (result.stderr || result.stdout).trim();
      await delay(500);
    }
    throw new Error(`launchctl bootstrap ${LABELS[job]} failed: ${message}`);
  }

  /** `bootout`して、外れるまで待つ（載っていなければ何もしない）。外れた時はtrue */
  async function unload(job: JobName): Promise<boolean> {
    if (!info(job).loaded) return false;
    launchctl(['bootout', target(job)]);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (!info(job).loaded) return true;
      await delay(100);
    }
    throw new Error(`launchctl bootout ${LABELS[job]} did not finish`);
  }

  /** `kickstart`。`kill`なら、動いているものを止めてから起こし直す */
  function kickstart(job: JobName, { kill = false }: { kill?: boolean } = {}): void {
    const result = launchctl(['kickstart', ...(kill ? ['-k'] : []), target(job)]);
    if (result.status !== 0) {
      throw new Error(
        `launchctl kickstart ${LABELS[job]} failed: ${(result.stderr || result.stdout).trim()}`,
      );
    }
  }

  function remove(job: JobName): void {
    rmSync(plistPath(job), { force: true });
  }

  const installed = (job: JobName) => existsSync(plistPath(job));

  return { info, write, load, unload, kickstart, remove, installed, plistPath };
}

export type Launchd = ReturnType<typeof createLaunchd>;
