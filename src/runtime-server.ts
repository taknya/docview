// Illustrateの常駐server。installでruntime directoryへcopyされ、`node runtime-server.ts`として
// 単独で動く。copyされるのは`RUNTIME_FILES`（service.ts）のfileだけなので、ほかのmoduleをimportしない。

import { createReadStream, readFileSync } from 'node:fs';
import http from 'node:http';
import { pipeline } from 'node:stream';

import type { ManifestLists } from './cockpit-folder.ts';
import type { IllustrationEntry } from './index-scan.ts';
import { createIssueTitles, linearTitleSource } from './issue-titles.ts';
import { type DataRoots, dataFileFromRequestUrl, servedFileFromRequestUrl } from './path-policy.ts';
import { createScanService } from './scan-service.ts';

interface RuntimeConfig {
  schemaVersion: number;
  serviceId: string;
  host: string;
  port: number;
  engineeringRoot: string;
  healthPath: string;
  /** 外付けHDDの置き場（`/data/<置き場>/…`）の入口。installがLocal Stateから渡す */
  dataRoots?: DataRoots;
}

const EXTERNAL_MEDIA_PATH = '/__external-media.json';
const SERVICE_ID = 'sapilio.illustrate';
const config = JSON.parse(process.env.ILLUSTRATE_CONFIG ?? '{}') as RuntimeConfig;
const sourceTreeSha = process.env.ILLUSTRATE_SOURCE_TREE_SHA;
if (
  config.schemaVersion !== 3 ||
  config.serviceId !== SERVICE_ID ||
  !config.engineeringRoot ||
  !sourceTreeSha
) {
  throw new Error('invalid Illustrate runtime configuration');
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

/** ビューアと、その部品。runtime directoryにcopyされた同じ場所から、起動時に読む */
const VIEWER_ASSETS: Record<string, { body: Buffer; type: string }> = {
  '/': {
    body: readFileSync(new URL('./viewer.html', import.meta.url)),
    type: 'text/html; charset=utf-8',
  },
  '/__viewer/model.js': {
    body: readFileSync(new URL('./viewer-model.js', import.meta.url)),
    type: 'text/javascript; charset=utf-8',
  },
  // コックピット本体。共有ドライブの`Projects/P-SOL-15/index.html`（手コピー）より先に返す＝repoの`cockpit.html`が常に正本
  '/P-SOL-15/index.html': {
    body: readFileSync(new URL('./cockpit.html', import.meta.url)),
    type: 'text/html; charset=utf-8',
  },
  '/__cockpit/model.js': {
    body: readFileSync(new URL('./cockpit-model.js', import.meta.url)),
    type: 'text/javascript; charset=utf-8',
  },
};
const COCKPIT_MANIFEST_PATH = '/__cockpit/manifest';
const dataRoots: DataRoots = config.dataRoots ?? {};
// 共有ドライブ・外付けHDDのfsは、すべてworker threadで行う。このthreadはfsを同期で呼ばない
// （Driveの読みが数秒止まっても、応答が止まらないように）。
const logEvent = (event: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ ...event, time: new Date().toISOString() })}\n`);
};
const scan = createScanService({
  engineeringRoot: config.engineeringRoot,
  dataRoots,
  log: logEvent,
});
// このthreadのloopの遅れを、前兆として記録する
const LAG_CHECK_MS = 500;
const LAG_LOG_MS = 2000;
let lagExpectedAt = Date.now() + LAG_CHECK_MS;
setInterval(() => {
  const lag = Date.now() - lagExpectedAt;
  if (lag >= LAG_LOG_MS) logEvent({ type: 'loop-lag', ms: lag });
  lagExpectedAt = Date.now() + LAG_CHECK_MS;
}, LAG_CHECK_MS).unref();
// issueのタイトルはLinearから裏で取る。取れる手段が無いときは、番号だけで動く
const titleSource = linearTitleSource(process.env);
const issueTitles = titleSource ? createIssueTitles({ source: titleSource }) : null;

function notFound(response: http.ServerResponse): void {
  response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  response.end('Not found');
}

function requestedRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) throw new Error('invalid range');
  let start: number;
  let end: number;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw new Error('invalid range');
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    start >= size
  ) {
    throw new Error('invalid range');
  }
  return { start, end: Math.min(end, size - 1) };
}

const server = http.createServer((request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' });
    response.end();
    return;
  }
  if (request.url === config.healthPath) {
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(
      JSON.stringify({
        schemaVersion: 3,
        serviceId: SERVICE_ID,
        sourceTreeSha,
        pid: process.pid,
        host: config.host,
        port: config.port,
        engineeringRoot: config.engineeringRoot,
      }),
    );
    return;
  }

  const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
  const viewerAsset = VIEWER_ASSETS[pathname];
  if (viewerAsset) {
    response.writeHead(200, {
      'content-type': viewerAsset.type,
      'content-length': viewerAsset.body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    response.end(request.method === 'HEAD' ? undefined : viewerAsset.body);
    return;
  }
  if (pathname === '/__index.json') {
    void sendIndex(request, response);
    return;
  }

  // コックピットの置き場の一覧。画面はこれを短い間隔で見て、変わったら読み直す（保存するだけで更新される）
  if (pathname === COCKPIT_MANIFEST_PATH) {
    // カードが指す資料のfileの更新時刻（assets）は、別のworkerの前回の結果を添える。まだ無ければnull（待たない）
    void sendSnapshot<ManifestLists>(request, response, 'manifest', (lists, at) => {
      const assets = scan.assets();
      return {
        files: lists.files,
        notes: lists.notes,
        at,
        assets: assets?.value ?? null,
        assetsAt: assets?.at ?? null,
      };
    });
    return;
  }

  if (pathname === EXTERNAL_MEDIA_PATH) {
    void sendSnapshot<boolean>(request, response, 'media', (connected) => ({
      externalMedia: { connected },
    }));
    return;
  }

  const dataRequest = dataFileFromRequestUrl(request.url);
  const requested = dataRequest ? null : servedFileFromRequestUrl(request.url);
  if (dataRequest) {
    void sendResolved(request, response, {
      op: 'data',
      mount: dataRequest.mount,
      relativeFile: dataRequest.relativeFile,
    });
  } else if (requested) {
    void sendResolved(request, response, {
      op: 'served',
      idName: requested.id,
      relativeFile: requested.relativeFile,
    });
  } else {
    notFound(response);
  }
});

/** 走査の結果が出るまで待つ上限。待つ間もloopは止まらない */
const SNAPSHOT_WAIT_MS = 5000;

function sendJson(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  body: string,
  scannedAt: number,
): void {
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    // 一覧がいつの走査の結果か（epoch ms）
    'x-illustrate-scanned-at': String(scannedAt),
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

function unavailable(response: http.ServerResponse, text: string): void {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '2' });
  response.end(text);
}

async function sendSnapshot<T>(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  kind: 'manifest' | 'media',
  toBody: (value: T, at: number) => unknown,
): Promise<void> {
  const snapshot = await scan.ready<T>(kind, SNAPSHOT_WAIT_MS);
  if (!snapshot) return unavailable(response, 'Not scanned yet');
  sendJson(request, response, JSON.stringify(toBody(snapshot.value, snapshot.at)), snapshot.at);
}

async function sendIndex(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): Promise<void> {
  const snapshot = await scan.ready<IllustrationEntry[]>('index', SNAPSHOT_WAIT_MS);
  if (!snapshot) return unavailable(response, 'Index unavailable');
  const entries = snapshot.value;
  issueTitles?.request([...new Set(entries.map((entry) => entry.id))]);
  const body = JSON.stringify(
    entries.map((entry) => {
      const issueTitle = issueTitles?.titleOf(entry.id);
      return issueTitle ? { ...entry, issueTitle } : entry;
    }),
  );
  sendJson(request, response, body, snapshot.at);
}

/** path解決（realpath・lstat・stat）はworkerで行う。Driveが詰まっていれば、時間切れで504を返す */
async function sendResolved(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  job:
    | { op: 'served'; idName: string; relativeFile: string }
    | { op: 'data'; mount: string; relativeFile: string },
): Promise<void> {
  const resolved = await scan.resolveFile(job);
  if (response.destroyed) return;
  if (!resolved.ok) {
    if (resolved.timeout) {
      response.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Drive is slow');
    } else {
      notFound(response);
    }
    return;
  }
  sendFile(request, response, resolved);
}

// 読み取りの失敗（ETIMEDOUT・ENOENTなど）で落ちない。応答の前なら404、始めた後なら接続を閉じる
function sendFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  file: { absolutePath: string; extension: string; size: number },
): void {
  const stats = { size: file.size };
  let range: { start: number; end: number } | null;
  try {
    range = requestedRange(request.headers.range, stats.size);
  } catch {
    response.writeHead(416, { 'content-range': `bytes */${stats.size}` });
    response.end();
    return;
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? stats.size - 1;
  const headers = {
    'content-type': MIME_TYPES[file.extension],
    'content-length': Math.max(0, end - start + 1),
    'accept-ranges': 'bytes',
    ...(range ? { 'content-range': `bytes ${start}-${end}/${stats.size}` } : {}),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (request.method === 'HEAD' || stats.size === 0) {
    response.writeHead(range ? 206 : 200, headers);
    response.end();
    return;
  }
  const stream = createReadStream(file.absolutePath, { start, end });
  // 開く前にclientが切れたら、読まずに閉じる（閉じた応答へpipeすると例外になる）
  response.once('close', () => stream.destroy());
  stream.once('error', () => {
    if (response.destroyed) return;
    if (!response.headersSent) notFound(response);
    else response.destroy();
  });
  // 開けてから応答を始める。開けなければ404にできる
  stream.once('open', () => {
    if (response.destroyed) return;
    response.writeHead(range ? 206 : 200, headers);
    // 途中の失敗・client切断で、双方を閉じる（errorは受けるので、processは落ちない）
    pipeline(stream, response, () => {});
  });
}

function shutdown(): void {
  server.close(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.listen(config.port, config.host, () =>
  process.stdout.write(
    `${JSON.stringify({ type: 'server-started', serviceId: SERVICE_ID, sourceTreeSha, pid: process.pid, port: config.port })}\n`,
  ),
);
