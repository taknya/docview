// illustrateが単独で動くための小さな部品（JSON file・lock・process識別・command実行・ngrok・CLIの出力）。
// 製品repoの`@sapilio/dev`から必要な分だけを写した。

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const COMMAND_EXIT = Object.freeze({ completed: 0, incomplete: 1, usage: 2 });

export class UsageError extends Error {}


// JSON fileの読み書きと、directoryを使ったlock。machine service（tunnel・illustrate）の
// 台帳と設定が使う。枠のunitは記録を持たないので使わない。


export function readJsonFile<T = unknown>(filePath: string, label = 'state'): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error(`${label} is corrupt: ${filePath}`, { cause: error });
  }
}

export function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, 'wx', mode);
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, filePath);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporaryPath, { force: true });
  }
}

interface LockProcessIdentity {
  alive: boolean;
  fingerprint: string | null;
}

interface LockOwner {
  ownerToken: string;
  pid: number;
  processFingerprint: string | null;
}

interface LockOptions {
  processIdentity?: (pid: number) => LockProcessIdentity;
  ownerToken?: string;
  attempts?: number;
  waitMs?: number;
}

export function defaultProcessIdentity(pid: number): LockProcessIdentity {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return { alive: true, fingerprint: stat.split(' ')[21] ?? null };
  } catch {
    try {
      process.kill(pid, 0);
      return { alive: true, fingerprint: null };
    } catch {
      return { alive: false, fingerprint: null };
    }
  }
}

type LockAttempt = 'wait' | 'removed';

/**
 * 既にあるlockを調べる。持ち主が生きていれば待ち、持ち主が死んでいれば消す。
 * 持ち主が死んだlockはその場で消す。退避しても読む処理が無く、残骸がLocal Stateに溜まるだけである。
 */
function inspectExistingLock(
  lockPath: string,
  processIdentity: (pid: number) => LockProcessIdentity,
  lastAttempt: boolean,
): LockAttempt {
  const ownerPath = path.join(lockPath, 'owner.json');
  const owner = existsSync(ownerPath) ? readJsonFile<LockOwner>(ownerPath, 'lock owner') : null;
  if (!owner) {
    if (lastAttempt) throw new Error(`lock exists without verifiable owner: ${lockPath}`);
    return 'wait';
  }
  const identity = processIdentity(owner.pid);
  if (identity.alive) {
    if (lastAttempt) throw new Error(`lock wait capacity exceeded: ${lockPath}`);
    return 'wait';
  }
  if (identity.fingerprint !== owner.processFingerprint) {
    throw new Error(`lock is owned by another or ambiguous process: ${lockPath}`);
  }
  rmSync(lockPath, { recursive: true, force: true });
  return 'removed';
}

function claim(
  lockPath: string,
  ownerToken: string,
  processIdentity: (pid: number) => LockProcessIdentity,
): () => void {
  // 直前の保持者がlockを解放するとき親directoryごと消える場合がある。試行ごとに親を作り直す。
  mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  mkdirSync(lockPath, { mode: 0o700 });
  writeJsonAtomic(path.join(lockPath, 'owner.json'), {
    ownerToken,
    pid: process.pid,
    processFingerprint: processIdentity(process.pid).fingerprint,
  });
  return () => {
    const owner = readJsonFile<LockOwner>(path.join(lockPath, 'owner.json'), 'lock owner');
    if (owner?.ownerToken === ownerToken) rmSync(lockPath, { recursive: true, force: true });
  };
}

/**
 * 非同期の処理を守るlock。同期版はAtomics.waitでthreadを止めるので、保持者がawaitしていると
 * 解放に戻れない。待つ側がevent loopへ譲る必要がある。
 */
export async function withDirectoryLock<T>(
  lockPath: string,
  operation: (ownerToken: string) => Promise<T>,
  {
    processIdentity = defaultProcessIdentity,
    ownerToken = randomBytes(16).toString('hex'),
    attempts = 100,
    waitMs = 10,
  }: LockOptions = {},
): Promise<T> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let release: (() => void) | null = null;
    try {
      release = claim(lockPath, ownerToken, processIdentity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      if (inspectExistingLock(lockPath, processIdentity, attempt === attempts - 1) === 'wait') {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      continue;
    }
    try {
      return await operation(ownerToken);
    } finally {
      release();
    }
  }
  throw new Error(`could not acquire lock: ${lockPath}`);
}

// processのidentity（pid・開始時刻・commandの指紋）。machine service（illustrate）が、
// 記録したprocessが今も同じものかを確かめるのに使う。枠のunitはprocess-composeに任せるので使わない。


export interface ProcessIdentity {
  alive: boolean;
  pid: number;
  startedAt?: string | null;
  commandFingerprint?: string;
}

function commandFingerprint(command: string): string {
  return createHash('sha256').update(command).digest('hex');
}

// 開始時刻の表記は`ps`を実行した環境のlocaleで変わるので、記録する側も照合する側も固定localeで読む。
// = 揃えないと、同じprocessでもlocaleの違う環境から見ると一致せず、生きているprocessを別物と誤判定する。
function processInspectionEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' };
}

/** `ps`が返す1行（`lstart command`）。identityの元になる生の文字列 */
function inspectProcessLine(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const result = spawnSync('/bin/ps', ['-o', 'lstart=', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
    env: processInspectionEnvironment(),
  });
  if (result.status !== 0 || result.stdout.trim().length === 0) return null;
  return result.stdout.trim();
}

export function inspectProcess(pid: number): ProcessIdentity {
  const output = inspectProcessLine(pid);
  if (output === null) return { alive: false, pid };
  const match = output.match(/^(.{24})\s+(.+)$/su);
  const startedAt = match?.[1]?.trim() ?? null;
  const command = match?.[2] ?? output;
  return {
    alive: true,
    pid,
    startedAt,
    commandFingerprint: commandFingerprint(command),
  };
}

export function assertProcessIdentity(
  expected: ProcessIdentity,
  actual: ProcessIdentity = inspectProcess(expected.pid),
): ProcessIdentity {
  if (
    !actual.alive ||
    actual.pid !== expected.pid ||
    actual.startedAt !== expected.startedAt ||
    actual.commandFingerprint !== expected.commandFingerprint
  ) {
    throw new Error(`process identity mismatch for pid ${expected.pid}`);
  }
  return actual;
}

// 外部command（git・docker・supabase・xcrun・adb・process-compose）を実行する口。
// すべての外部commandはRunnerを通す。testはFakeRunnerを差し込み、渡すcommandと引数を確かめる。


export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  /** `run`が`timeoutMs`を超えたときにcommandへ送るsignal（既定はSIGTERM）。応答しないcommandは`SIGKILL`で確実に止める */
  killSignal?: NodeJS.Signals;
  inheritStdio?: boolean;
  /** processを切り離し、このfileへstdout/stderrを書く（起動確認だけ待つ） */
  detachedLogPath?: string;
}

export interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** commandが無い（ENOENT）など、起動そのものに失敗したとき */
  error?: NodeJS.ErrnoException;
}

export interface Runner {
  run(command: string, args: readonly string[], options?: RunOptions): RunResult;
}

export const defaultRunner: Runner = {
  run(command, args, options = {}) {
    if (options.detachedLogPath) {
      // 起動errorを親へ返してから切り離す。子processの管理情報は保存しない。
      const script = `
        const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
        const [command, args, log] = process.argv.slice(1);
        fs.mkdirSync(path.dirname(log), {recursive:true});
        const fd = fs.openSync(log, 'a');
        const child = cp.spawn(command, JSON.parse(args), {detached:true, stdio:['ignore', fd, fd]});
        child.once('error', error => { console.error(error.message); process.exitCode=1; });
        child.once('spawn', () => { child.unref(); fs.closeSync(fd); });
      `;
      return this.run(
        process.execPath,
        ['-e', script, command, JSON.stringify(args), options.detachedLogPath],
        { cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs },
      );
    }
    const result = spawnSync(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      input: options.input,
      timeout: options.timeoutMs,
      ...(options.killSignal ? { killSignal: options.killSignal } : {}),
      encoding: 'utf8',
      stdio: options.inheritStdio ? 'inherit' : 'pipe',
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      ...(result.error ? { error: result.error as NodeJS.ErrnoException } : {}),
    };
  },
};


// ngrokのprocessとaccountのendpointに触る口。tunnelはこの口だけを通してngrokを扱う。



export interface SpawnRequest {
  domain: string;
  upstream: string;
  metadata: Record<string, unknown>;
  logFile: string;
  trafficPolicyFile: string | null;
}

/** accountにあるendpoint。nonceは起動時に`--metadata`へ入れた値 */
export interface NgrokEndpoint {
  domain: string;
  nonce: string | null;
}

export interface Ngrok {
  spawn(request: SpawnRequest): number;
  kill(pid: number): void;
  /** pidのprocessのcommand。processが無ければnull */
  commandOf(pid: number): string | null;
  endpoints(): Promise<NgrokEndpoint[]>;
}

type SpawnProcess = (file: string, args: string[], logFile: string) => number;

// ngrokは常駐するので、終わりを待つRunnerではなく切り離したprocessとして起こす。
const spawnDetached: SpawnProcess = (file, args, logFile) => {
  const output = openSync(logFile, 'a', 0o600);
  const child = spawn(file, args, { detached: true, stdio: ['ignore', output, output] });
  closeSync(output);
  child.on('error', () => {});
  child.unref();
  if (child.pid === undefined) throw new Error(`${file} could not be started`);
  return child.pid;
};

function nonceOf(metadata: unknown): string | null {
  if (typeof metadata !== 'string' || metadata.length === 0) return null;
  try {
    const nonce = JSON.parse(metadata)?.nonce;
    return typeof nonce === 'string' ? nonce : null;
  } catch {
    return null;
  }
}

export function createNgrok({
  runner = defaultRunner,
  spawnProcess = spawnDetached,
  binary = 'ngrok',
}: {
  runner?: Runner;
  spawnProcess?: SpawnProcess;
  binary?: string;
} = {}): Ngrok {
  return {
    spawn({ domain, upstream, metadata, logFile, trafficPolicyFile }) {
      const args = ['http', upstream, '--url', `https://${domain}`];
      args.push('--metadata', JSON.stringify(metadata), '--log', logFile, '--log-format', 'json');
      if (trafficPolicyFile) args.push('--traffic-policy-file', trafficPolicyFile);
      return spawnProcess(binary, args, logFile);
    },
    kill(pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
    },
    commandOf(pid) {
      const result = runner.run('/bin/ps', ['-o', 'command=', '-p', String(pid)]);
      const command = result.stdout.trim();
      return result.status === 0 && command.length > 0 ? command : null;
    },
    async endpoints() {
      const result = runner.run(binary, ['api', 'endpoints', 'list', '--limit', '100']);
      if (result.error || result.status !== 0) {
        throw new Error(
          `ngrok api failed: ${(result.stderr || result.error?.message || '').trim()}`,
        );
      }
      const { endpoints } = JSON.parse(result.stdout) as {
        endpoints?: { url?: string; public_url?: string; metadata?: unknown }[];
      };
      if (!Array.isArray(endpoints)) throw new Error('ngrok api returned no endpoint list');
      return endpoints.map((endpoint) => ({
        domain: new URL(String(endpoint.url ?? endpoint.public_url)).hostname,
        nonce: nonceOf(endpoint.metadata),
      }));
    },
  };
}

// CLIの出力。結果はJSONでstdoutへ書く。人とagentが同じものを読む。

/** 秘密を持つkey。値を`[REDACTED]`にして出す */
const REDACTED_KEYS = new Set(['creationToken', 'token']);

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      REDACTED_KEYS.has(key) ? '[REDACTED]' : redact(child),
    ]),
  );
}

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export function writeJson(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(redact(value), null, 2)}\n`);
}

/** `ngrok.json`。動いているngrokのprocessを見つけるための記録で、持ち主は持たない */
export interface TunnelState {
  role: string;
  pid: number;
  nonce: string;
  domain: string;
  upstream: string;
}

/** pidが生きていて、そのcommandにnonceがあるか。pidが別のprocessに使われていればnonceが無い */
function isNgrokRunning(tunnel: TunnelState, ngrok: Ngrok): boolean {
  if (!Number.isSafeInteger(tunnel.pid) || tunnel.pid < 1 || !tunnel.nonce) return false;
  return ngrok.commandOf(tunnel.pid)?.includes(tunnel.nonce) === true;
}

const WAIT_ATTEMPTS = 40;
const WAIT_INTERVAL_MS = 250;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function logTail(logFile: string): string {
  if (!existsSync(logFile)) return '(no ngrok log)';
  return readFileSync(logFile, 'utf8').trim().split('\n').slice(-5).join('\n');
}

async function waitForEndpoint(tunnel: TunnelState, ngrok: Ngrok, logFile: string) {
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    const endpoints = await ngrok.endpoints();
    if (endpoints.some(({ domain, nonce }) => domain === tunnel.domain && nonce === tunnel.nonce)) {
      return;
    }
    if (!isNgrokRunning(tunnel, ngrok)) {
      throw new Error(`ngrok exited before ${tunnel.domain} came online:\n${logTail(logFile)}`);
    }
    await delay(WAIT_INTERVAL_MS);
  }
  throw new Error(`ngrok endpoint did not come online: ${tunnel.domain}\n${logTail(logFile)}`);
}

async function stopProcess(tunnel: TunnelState, ngrok: Ngrok): Promise<void> {
  ngrok.kill(tunnel.pid);
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    if (!isNgrokRunning(tunnel, ngrok)) return;
    await delay(WAIT_INTERVAL_MS);
  }
  throw new Error(`ngrok did not stop: pid ${tunnel.pid}`);
}

interface StartTunnelResult {
  action: 'start' | 'reuse';
  tunnel: TunnelState;
}

interface LaunchNgrokRequest {
  role: string;
  domain: string;
  upstream: string;
  /** ngrokの記録（`ngrok.json`） */
  recordFile: string;
  /** 記録の読み書きと起動・停止を守るlock */
  lockFile: string;
  logFile: string;
  /** 起動のたびに`file`へ書き直し、ngrokへ渡すTraffic Policy */
  trafficPolicy?: { file: string; policy: unknown };
  /** 動いている記録を使い回すか。使い回さなければ、先に止めてから起こす */
  reuse(running: TunnelState): boolean;
}

/**
 * ngrokを起こして、domainのendpointが上がるまで待つ。動いている記録が`reuse`を満たせば、使い回す（冪等）。
 * 起動に失敗したら、起こしたngrokを止めて記録を消す。
 */
export async function launchNgrok(
  request: LaunchNgrokRequest,
  ngrok: Ngrok = createNgrok(),
): Promise<StartTunnelResult> {
  const { role, domain, upstream, recordFile, lockFile, logFile, trafficPolicy, reuse } = request;
  const started = await withDirectoryLock(lockFile, async (): Promise<StartTunnelResult> => {
    const current = readJsonFile<TunnelState>(recordFile, 'tunnel state');
    if (current && isNgrokRunning(current, ngrok)) {
      if (reuse(current)) return { action: 'reuse', tunnel: current };
      await stopProcess(current, ngrok);
    }
    if (current) rmSync(recordFile, { force: true });
    const nonce = randomBytes(16).toString('hex');
    if (trafficPolicy) writeJsonAtomic(trafficPolicy.file, trafficPolicy.policy);
    mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
    rmSync(logFile, { force: true });
    const pid = ngrok.spawn({
      domain,
      upstream,
      metadata: { service: 'sapilio.tunnel', role, nonce },
      logFile,
      trafficPolicyFile: trafficPolicy?.file ?? null,
    });
    const tunnel: TunnelState = { role, pid, nonce, domain, upstream };
    writeJsonAtomic(recordFile, tunnel);
    return { action: 'start', tunnel };
  });
  if (started.action === 'reuse') return started;

  try {
    await waitForEndpoint(started.tunnel, ngrok, logFile);
  } catch (error) {
    await withDirectoryLock(lockFile, async () => {
      if (isNgrokRunning(started.tunnel, ngrok)) await stopProcess(started.tunnel, ngrok);
      rmSync(recordFile, { force: true });
    });
    throw error;
  }
  return started;
}

/**
 * 記録fileのngrokを止めて記録を消す。記録のpidとnonceで見つけるので、前の借り手のworktreeが
 * 消えていても止められる。無いもの・死んでいるもの（pidが別のprocessに使われているものを含む）にも
 * 成功する（冪等）。
 */
export async function stopNgrokRecord(
  { recordFile, lockFile }: { recordFile: string; lockFile: string },
  ngrok: Ngrok = createNgrok(),
): Promise<{ stopped: boolean; tunnel: TunnelState | null }> {
  return withDirectoryLock(lockFile, async () => {
    const current = readJsonFile<TunnelState>(recordFile, 'tunnel state');
    if (!current) return { stopped: false, tunnel: null };
    const running = isNgrokRunning(current, ngrok);
    if (running) await stopProcess(current, ngrok);
    rmSync(recordFile, { force: true });
    return { stopped: running, tunnel: current };
  });
}

