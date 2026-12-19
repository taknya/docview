// Docviewの常駐server。installでruntime directoryへcopyされ、`node runtime-server.ts`として
// 単独で動く。copyされるのは`RUNTIME_FILES`（service.ts）のfileだけなので、ほかのmoduleをimportしない。

import { createReadStream, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';

import type { IllustrationEntry } from './index-scan.ts';
import { createIssueTitles, linearTitleSource } from './issue-titles.ts';
import { markdownPage } from './markdown.ts';
import {
  type DataRoots,
  dataFileFromRequestUrl,
  type Namespace,
  servedFileFromRequestUrl,
  setNamespaces,
} from './path-policy.ts';
import { createScanService } from './scan-service.ts';

interface RuntimeConfig {
  schemaVersion: number;
  serviceId: string;
  host: string;
  port: number;
  engineeringRoot: string;
  healthPath: string;
  /** 配信する識別子の種類（接頭辞と置き場）。設定の`namespaces` */
  namespaces: Namespace[];
  /** issueのタイトルを引くLinearのteam key。無ければタイトルは出ない */
  linearTeam?: string;
  /** 外付けHDDなどの置き場（`/data/<置き場>/…`）の入口。設定の`dataRoots` */
  dataRoots?: DataRoots;
  /** 読んだ題・refsを残すfile（stateDirの中） */
  headCacheFile?: string;
}

const EXTERNAL_MEDIA_PATH = '/__external-media.json';
const SERVICE_ID = 'docview';
const config = JSON.parse(process.env.DOCVIEW_CONFIG ?? '{}') as RuntimeConfig;
const sourceTreeSha = process.env.DOCVIEW_SOURCE_TREE_SHA;
if (
  config.schemaVersion !== 3 ||
  config.serviceId !== SERVICE_ID ||
  !config.engineeringRoot ||
  !Array.isArray(config.namespaces) ||
  !sourceTreeSha
) {
  throw new Error('invalid Docview runtime configuration');
}

setNamespaces(config.namespaces);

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
    // 部品のURLに版を入れる（版が変わると別のURLになり、browserに前の版が残らない）
    body: Buffer.from(
      readFileSync(new URL('./viewer.html', import.meta.url), 'utf8').replaceAll(
        '__VERSION__',
        sourceTreeSha.slice(0, 12),
      ),
    ),
    type: 'text/html; charset=utf-8',
  },
  '/__viewer/ids.json': {
    body: Buffer.from(
      JSON.stringify({
        issuePrefix: config.namespaces.find((namespace) => namespace.kind === 'issue')?.prefix ?? '',
        linear: Boolean(config.linearTeam),
        // 開いたままの画面が、版が変わったことに気づいて読み直すための印
        version: sourceTreeSha,
      }),
    ),
    type: 'application/json; charset=utf-8',
  },
  '/__viewer/model.js': {
    body: readFileSync(new URL('./viewer-model.js', import.meta.url)),
    type: 'text/javascript; charset=utf-8',
  },
  '/__viewer/links.js': {
    body: readFileSync(new URL('./link-policy.js', import.meta.url)),
    type: 'text/javascript; charset=utf-8',
  },
};
// 資料の <base> に関わらず、今の docview と同じ origin から読み込む。
const documentLinkScript = Buffer.from(
  `\n<script type="module">const { watchLinks } = await import(location.origin + '/__viewer/links.js?v=${sourceTreeSha.slice(0, 12)}'); watchLinks(document);</script>\n`,
);
const dataRoots: DataRoots = config.dataRoots ?? {};
// 共有ドライブ・外付けHDDのfsは、すべてworker threadで行う。このthreadはfsを同期で呼ばない
// （Driveの読みが数秒止まっても、応答が止まらないように）。
const logEvent = (event: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ ...event, time: new Date().toISOString() })}\n`);
};
const scan = createScanService({
  engineeringRoot: config.engineeringRoot,
  namespaces: config.namespaces,
  dataRoots,
  ...(config.headCacheFile ? { headCacheFile: config.headCacheFile } : {}),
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
const issuePrefix = config.namespaces.find((namespace) => namespace.kind === 'issue')?.prefix;
const titleSource = config.linearTeam ? linearTitleSource(process.env, config.linearTeam) : null;
const issueTitles =
  titleSource && issuePrefix ? createIssueTitles({ source: titleSource, issuePrefix }) : null;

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
    'x-docview-scanned-at': String(scannedAt),
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

function unavailable(response: http.ServerResponse, text: string, status = 503): void {
  if (response.destroyed || response.headersSent) return;
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'retry-after': '2',
  });
  response.end(text);
}

async function sendSnapshot<T>(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  kind: 'media',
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
  if (resolved.extension === '.md') {
    void sendMarkdown(request, response, resolved);
    return;
  }
  sendFile(request, response, resolved);
}

/** .mdは大きさの上限を超えるものは変換しない（読める形にするのは文書だけ） */
const MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;

/** .mdを読める形（HTML）にして返す。Driveのオンラインのみのfileは、読めるまで上限まで読み直す */
async function sendMarkdown(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  file: { absolutePath: string; size: number },
): Promise<void> {
  if (file.size > MARKDOWN_MAX_BYTES) return unavailable(response, 'Markdown is too large', 413);
  const deadline = Date.now() + FIRST_READ_TIMEOUT_MS;
  let source: string | null = null;
  for (let tries = 1; source === null; tries += 1) {
    if (response.destroyed) return;
    try {
      source = await readFile(file.absolutePath, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ETIMEDOUT' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
        continue;
      }
      if (code === 'ENOENT') return notFound(response);
      logEvent({ type: 'read-failed', code, tries, file: file.absolutePath });
      return unavailable(response, `Cannot read file: ${code ?? 'unknown'}`, code === 'ETIMEDOUT' ? 504 : 503);
    }
  }
  if (response.destroyed) return;
  const body = Buffer.concat([
    Buffer.from(markdownPage(source, path.basename(file.absolutePath, '.md'))),
    documentLinkScript,
  ]);
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(request.method === 'HEAD' ? undefined : body);
}

/** 最初の1回の読みを待つ上限。Driveのオンラインのみのfileは、読みの間に手元へダウンロードされる */
const FIRST_READ_TIMEOUT_MS = 20_000;
/** Driveのオンラインのみのfileは、最初の読みがETIMEDOUTで失敗しても、裏でダウンロードが進む。上限まで、この間隔で読み直す */
const READ_RETRY_MS = 1000;

// 読み取りの失敗（ETIMEDOUT・EDEADLK・ENOENTなど）で落ちない。
// 応答を始める前に最初の読みを済ませ、失敗は応答にする（始めた後に切ると、clientには空の応答になる）。
// Driveのオンラインのみのfileは、最初の読みが数秒かかる・失敗することがある。
function sendFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  file: { absolutePath: string; extension: string; size: number },
): void {
  const stats = { size: file.size };
  const addLinkScript = file.extension === '.html' || file.extension === '.htm';
  let range: { start: number; end: number } | null;
  try {
    range = addLinkScript ? null : requestedRange(request.headers.range, stats.size);
  } catch {
    response.writeHead(416, { 'content-range': `bytes */${stats.size}` });
    response.end();
    return;
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? stats.size - 1;
  const headers = {
    'content-type': MIME_TYPES[file.extension],
    'content-length': Math.max(0, end - start + 1) + (addLinkScript ? documentLinkScript.length : 0),
    ...(!addLinkScript ? { 'accept-ranges': 'bytes' } : {}),
    ...(range ? { 'content-range': `bytes ${start}-${end}/${stats.size}` } : {}),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (request.method === 'HEAD' || stats.size === 0) {
    response.writeHead(range ? 206 : 200, headers);
    response.end(request.method === 'GET' && addLinkScript ? documentLinkScript : undefined);
    return;
  }
  let settled = false;
  let stream: ReturnType<typeof createReadStream> | null = null;
  // 開く前・最初の読みの前にclientが切れたら、読まずに閉じる（閉じた応答へpipeすると例外になる）
  response.once('close', () => {
    settled = true;
    clearTimeout(timer);
    stream?.destroy();
  });
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    logEvent({ type: 'read-timeout', ms: FIRST_READ_TIMEOUT_MS, file: file.absolutePath });
    stream?.destroy();
    unavailable(response, 'Drive is slow', 504);
  }, FIRST_READ_TIMEOUT_MS);
  timer.unref();

  const attempt = (tries: number): void => {
    const current = createReadStream(file.absolutePath, { start, end });
    stream = current;
    current.once('error', (error: NodeJS.ErrnoException) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (settled) return;
      // 時間切れ（FIRST_READ_TIMEOUT_MS）まで、待って読み直す
      if (error.code === 'ETIMEDOUT') {
        setTimeout(() => {
          if (!settled) attempt(tries + 1);
        }, READ_RETRY_MS).unref();
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error.code === 'ENOENT') return notFound(response);
      logEvent({ type: 'read-failed', code: error.code, tries, file: file.absolutePath });
      unavailable(response, `Cannot read file: ${error.code ?? 'unknown'}`, 503);
    });
    // 最初の読みが済んでから応答を始める。読めなければ、404・503・504にできる
    current.once('readable', () => {
      if (settled || response.destroyed) return;
      settled = true;
      clearTimeout(timer);
      response.writeHead(range ? 206 : 200, headers);
      const first = current.read() as Buffer | null;
      if (first) response.write(first);
      // 途中の失敗・client切断で、双方を閉じる（errorは受けるので、processは落ちない）
      if (addLinkScript) {
        // 末尾に足すと、ファイル冒頭の doctype はそのままブラウザに届く。
        pipeline(current, async function* (chunks) {
          yield* chunks;
          yield documentLinkScript;
        }, response, () => {});
      } else {
        pipeline(current, response, () => {});
      }
    });
  };
  attempt(1);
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
