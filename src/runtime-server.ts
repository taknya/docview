// Illustrateの常駐server。installでruntime directoryへcopyされ、`node runtime-server.ts`として
// 単独で動く。copyされるのは`RUNTIME_FILES`（service.ts）のfileだけなので、ほかのmoduleをimportしない。

import { createReadStream, readFileSync, statSync } from 'node:fs';
import http from 'node:http';

import { createIllustrationIndex } from './index-scan.ts';
import { createIssueTitles, linearTitleSource } from './issue-titles.ts';
import { resolveServedFile, servedFileFromRequestUrl } from './path-policy.ts';

interface RuntimeConfig {
  schemaVersion: number;
  serviceId: string;
  host: string;
  port: number;
  engineeringRoot: string;
  healthPath: string;
}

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
};
const illustrations = createIllustrationIndex({ engineeringRoot: config.engineeringRoot });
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
    let body: string;
    try {
      const entries = illustrations.list();
      issueTitles?.request([...new Set(entries.map((entry) => entry.id))]);
      body = JSON.stringify(
        entries.map((entry) => {
          const issueTitle = issueTitles?.titleOf(entry.id);
          return issueTitle ? { ...entry, issueTitle } : entry;
        }),
      );
    } catch {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Index unavailable');
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
    return;
  }

  const requested = servedFileFromRequestUrl(request.url);
  if (!requested) {
    notFound(response);
    return;
  }
  try {
    const file = resolveServedFile({ engineeringRoot: config.engineeringRoot, ...requested });
    const stats = statSync(file.absolutePath);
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
    response.writeHead(range ? 206 : 200, {
      'content-type': MIME_TYPES[file.extension],
      'content-length': Math.max(0, end - start + 1),
      'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${start}-${end}/${stats.size}` } : {}),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    if (request.method === 'HEAD' || stats.size === 0) response.end();
    else createReadStream(file.absolutePath, { start, end }).pipe(response);
  } catch {
    notFound(response);
  }
});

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
