// 共有ドライブに触る処理を、serverのmain threadから離して実行するworker thread。
// runtime directoryへcopyされ、scan-service.tsから`new Worker`で起動される。標準moduleと、
// 同じdirectoryのfileだけをimportする。
//
// 共有ドライブ（Google Drive File Provider）の同期fs呼び出しは、同期・変更通知の処理中に数秒止まる。
// main threadで呼ぶとserver全体の応答が止まるので、fsに触る呼び出しはすべてここで行い、
// mainは結果（snapshot）を受け取るだけにする。

import { statSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

import { createAssetScanner } from './cockpit-assets.ts';
import { listDecisionFiles } from './cockpit-folder.ts';
import { createIllustrationIndex } from './index-scan.ts';
import {
  type DataRoots,
  dataMountsConnected,
  resolveDataFile,
  resolveServedFile,
} from './path-policy.ts';

export type WorkerKind = 'index' | 'manifest' | 'assets' | 'media' | 'resolve';

export interface ScanWorkerData {
  kind: WorkerKind;
  engineeringRoot: string;
  dataRoots: DataRoots;
  /** 走査が終わってから次を始めるまでの間隔（ms） */
  intervalMs: number;
}

export type ResolveJob =
  | { id: number; op: 'served'; idName: string; relativeFile: string }
  | { id: number; op: 'data'; mount: string; relativeFile: string };

export type ResolveReply =
  | { id: number; ok: true; absolutePath: string; extension: string; size: number }
  | { id: number; ok: false; message: string };

const data = workerData as ScanWorkerData;
const port = parentPort;
if (!port) throw new Error('scan-worker must run as a worker thread');
const post = (message: unknown): void => port.postMessage(message);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loop(scan: () => unknown, type: string): Promise<never> {
  for (;;) {
    const startedAt = Date.now();
    try {
      const value = scan();
      post({ type, ok: true, value, at: Date.now(), ms: Date.now() - startedAt });
    } catch (error) {
      post({
        type,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        at: Date.now(),
        ms: Date.now() - startedAt,
      });
    }
    await sleep(data.intervalMs);
  }
}

if (data.kind === 'index') {
  const index = createIllustrationIndex({ engineeringRoot: data.engineeringRoot });
  void loop(() => index.list(), 'index');
} else if (data.kind === 'manifest') {
  void loop(() => listDecisionFiles(data.engineeringRoot), 'manifest');
} else if (data.kind === 'assets') {
  // カードの資料のfileは数が多くなりうるので、一覧（manifest）とは別のworkerで、ゆっくり走査する
  const assets = createAssetScanner({ engineeringRoot: data.engineeringRoot });
  void loop(() => assets.scan(), 'assets');
} else if (data.kind === 'media') {
  // 外付けHDDは共有ドライブとは別の止まり方をするので、別のworkerで見る
  void loop(() => dataMountsConnected(data.dataRoots), 'media');
} else {
  port.on('message', (job: ResolveJob) => {
    let reply: ResolveReply;
    try {
      const file =
        job.op === 'served'
          ? resolveServedFile({
              engineeringRoot: data.engineeringRoot,
              id: job.idName,
              relativeFile: job.relativeFile,
            })
          : resolveDataFile({
              dataRoots: data.dataRoots,
              mount: job.mount,
              relativeFile: job.relativeFile,
            });
      reply = {
        id: job.id,
        ok: true,
        absolutePath: file.absolutePath,
        extension: file.extension,
        size: statSync(file.absolutePath).size,
      };
    } catch (error) {
      reply = { id: job.id, ok: false, message: error instanceof Error ? error.message : 'failed' };
    }
    post(reply);
  });
}
