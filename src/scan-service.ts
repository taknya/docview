// serverのmain threadから、共有ドライブ・外付けHDDのfsを切り離す。
// runtime directoryへcopyされ、runtime-server.tsから読まれるので、標準moduleと同じdirectoryのfileだけをimportする。
//
// - 一覧（図解・コックピットのmanifest・HDDの接続）は、worker threadが定期的に走査し、
//   mainは「前回の結果」を即答する。Driveが詰まっても、mainは待たない。
// - 配信するfileのpath解決（realpath・lstat・stat）もworkerで行い、mainはawaitするだけにする。
// - workerが一定時間、結果を返さなければ（Driveの読みが詰まったまま）、そのworkerだけを殺して作り直す。
//   mainとprocessは落とさない。

import { Worker } from 'node:worker_threads';

import type { IllustrationEntry } from './index-scan.ts';
import type { CardAssets } from './cockpit-assets.ts';
import type { ManifestFile } from './cockpit-folder.ts';
import type { DataRoots } from './path-policy.ts';
import type { ResolveJob, ResolveReply, ScanWorkerData, WorkerKind } from './scan-worker.ts';

export interface Snapshot<T> {
  value: T;
  /** 走査が終わった時刻（epoch ms） */
  at: number;
  /** 走査にかかった時間（ms） */
  ms: number;
}

export type ResolvedFile =
  | { ok: true; absolutePath: string; extension: string; size: number }
  | { ok: false; timeout: boolean; message: string };

type Request =
  | { op: 'served'; idName: string; relativeFile: string }
  | { op: 'data'; mount: string; relativeFile: string };

export interface ScanServiceOptions {
  engineeringRoot: string;
  dataRoots: DataRoots;
  /** 構造化logを1行で出す（既定は何もしない） */
  log?: (event: Record<string, unknown>) => void;
  now?: () => number;
  workerUrl?: URL;
  /** 走査の間隔（ms）。走査が終わってから次を始めるまで */
  intervalMs?: Partial<Record<'index' | 'manifest' | 'assets' | 'media', number>>;
  /** この時間、結果が来なければworkerを作り直す（ms） */
  stallMs?: number;
  /** 1回のpath解決を待つ上限（ms） */
  resolveTimeoutMs?: number;
  resolvePoolSize?: number;
}

const DEFAULT_INTERVAL_MS = { index: 5000, manifest: 2000, assets: 5000, media: 5000 };
const DEFAULT_STALL_MS = 60_000;
const DEFAULT_RESOLVE_TIMEOUT_MS = 20_000;
const DEFAULT_POOL_SIZE = 3;
/** 走査・解決がこれ以上かかったら、前兆として記録する */
const SLOW_MS = 2000;

export function createScanService(options: ScanServiceOptions) {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const workerUrl = options.workerUrl ?? new URL('./scan-worker.ts', import.meta.url);
  const stallMs = options.stallMs ?? DEFAULT_STALL_MS;
  const resolveTimeoutMs = options.resolveTimeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  const intervals = { ...DEFAULT_INTERVAL_MS, ...options.intervalMs };
  let stopped = false;

  const spawn = (kind: WorkerKind): Worker => {
    const workerData: ScanWorkerData = {
      kind,
      engineeringRoot: options.engineeringRoot,
      dataRoots: options.dataRoots,
      intervalMs: kind === 'resolve' ? 0 : intervals[kind],
    };
    return new Worker(workerUrl, { workerData });
  };

  // ---- 定期走査（index・manifest・media） ----
  type Scanned = 'index' | 'manifest' | 'assets' | 'media';
  const snapshots: { [K in Scanned]?: Snapshot<unknown> } = {};
  const waiters: { [K in Scanned]: (() => void)[] } = {
    index: [],
    manifest: [],
    assets: [],
    media: [],
  };
  const scanners = new Map<Scanned, { worker: Worker; lastSeen: number }>();

  function startScanner(kind: Scanned): void {
    if (stopped) return;
    const worker = spawn(kind);
    const entry = { worker, lastSeen: now() };
    scanners.set(kind, entry);
    worker.on(
      'message',
      (message: {
        type: string;
        ok: boolean;
        value?: unknown;
        message?: string;
        at: number;
        ms: number;
      }) => {
        entry.lastSeen = now();
        if (message.ok) {
          snapshots[kind] = { value: message.value, at: message.at, ms: message.ms };
          for (const wake of waiters[kind].splice(0)) wake();
        } else {
          log({ type: 'scan-failed', kind, message: message.message });
        }
        if (message.ms >= SLOW_MS) log({ type: 'scan-slow', kind, ms: message.ms });
      },
    );
    const restart = (reason: string) => {
      if (scanners.get(kind) !== entry) return;
      scanners.delete(kind);
      log({ type: 'scanner-restart', kind, reason });
      void worker.terminate();
      setTimeout(() => startScanner(kind), 1000).unref();
    };
    worker.on('error', (error) => restart(`error: ${error.message}`));
    worker.on('exit', () => restart('exit'));
  }

  for (const kind of ['index', 'manifest', 'assets', 'media'] as const) startScanner(kind);

  // 結果が長く来ないworkerは、詰まっているとみなして作り直す（mainは止まらない）
  const watchdog = setInterval(() => {
    for (const [kind, entry] of scanners) {
      const quiet = now() - entry.lastSeen;
      if (quiet > stallMs + intervals[kind]) {
        scanners.delete(kind);
        log({ type: 'scanner-restart', kind, reason: `stalled ${quiet}ms` });
        void entry.worker.terminate();
        setTimeout(() => startScanner(kind), 0).unref();
      }
    }
  }, 5000);
  watchdog.unref();

  function snapshot<T>(kind: Scanned): Snapshot<T> | null {
    return (snapshots[kind] as Snapshot<T> | undefined) ?? null;
  }

  /** 最初の結果が出るまで待つ（出なければnull）。mainは止まらない */
  function ready<T>(kind: Scanned, timeoutMs: number): Promise<Snapshot<T> | null> {
    const current = snapshot<T>(kind);
    if (current) return Promise.resolve(current);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(snapshot<T>(kind)), timeoutMs);
      waiters[kind].push(() => {
        clearTimeout(timer);
        resolve(snapshot<T>(kind));
      });
    });
  }

  // ---- 配信するfileのpath解決 ----
  interface Pending {
    resolve: (value: ResolvedFile) => void;
    timer: NodeJS.Timeout;
    startedAt: number;
  }
  interface PoolWorker {
    worker: Worker;
    pending: Map<number, Pending>;
  }
  const pool: PoolWorker[] = [];
  let nextJobId = 1;

  function failAll(entry: PoolWorker, message: string, timeout: boolean): void {
    for (const [id, pending] of entry.pending) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, timeout, message });
      entry.pending.delete(id);
    }
  }

  function startPoolWorker(index: number): void {
    if (stopped) return;
    const entry: PoolWorker = { worker: spawn('resolve'), pending: new Map() };
    pool[index] = entry;
    entry.worker.on('message', (reply: ResolveReply) => {
      const pending = entry.pending.get(reply.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      entry.pending.delete(reply.id);
      const ms = now() - pending.startedAt;
      if (ms >= SLOW_MS) log({ type: 'resolve-slow', ms });
      pending.resolve(
        reply.ok
          ? {
              ok: true,
              absolutePath: reply.absolutePath,
              extension: reply.extension,
              size: reply.size,
            }
          : { ok: false, timeout: false, message: reply.message },
      );
    });
    const replace = (reason: string) => {
      if (pool[index] !== entry) return;
      failAll(entry, reason, false);
      void entry.worker.terminate();
      setTimeout(() => startPoolWorker(index), 0).unref();
    };
    entry.worker.on('error', (error) => replace(`worker error: ${error.message}`));
    entry.worker.on('exit', () => replace('worker exit'));
  }
  for (let index = 0; index < (options.resolvePoolSize ?? DEFAULT_POOL_SIZE); index += 1) {
    startPoolWorker(index);
  }

  /** 配信するfileの実pathと大きさを、workerで解決する。Driveが詰まっても、mainは待たずに時間切れで返す */
  function resolveFile(request: Request): Promise<ResolvedFile> {
    const index = pool.reduce(
      (best, entry, i) => (entry.pending.size < (pool[best]?.pending.size ?? Infinity) ? i : best),
      0,
    );
    const entry = pool[index];
    if (!entry) return Promise.resolve({ ok: false, timeout: false, message: 'no worker' });
    const id = nextJobId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        log({ type: 'resolve-timeout', ms: resolveTimeoutMs });
        // 詰まったworkerは作り直す（待っていた他の解決も、同じworkerなので失敗にする）
        failAll(entry, 'timeout', true);
        void entry.worker.terminate();
      }, resolveTimeoutMs);
      timer.unref();
      entry.pending.set(id, { resolve, timer, startedAt: now() });
      const job: ResolveJob = { id, ...request };
      entry.worker.postMessage(job);
    });
  }

  return {
    index: () => snapshot<IllustrationEntry[]>('index'),
    manifest: () => snapshot<ManifestFile[]>('manifest'),
    assets: () => snapshot<CardAssets>('assets'),
    externalMediaConnected: () => snapshot<boolean>('media'),
    ready,
    resolveFile,
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(watchdog);
      const workers = [...scanners.values()].map((entry) => entry.worker);
      workers.push(...pool.map((entry) => entry.worker));
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}
