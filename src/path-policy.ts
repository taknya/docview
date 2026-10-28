// Illustrateが配信してよいfileの決まり。runtime directoryへcopyされ、runtime-server.tsから
// 単独で読まれるので、このfileはnodeの標準module以外をimportしない。

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * 配信する識別子と、公開root（`Shared drives/Sapilio/Engineering`）の中の置き場。
 * URLの先頭はLinearの識別子そのもので、issue（`SOL-N`）とproject（`P-SOL-N`）は形で見分ける。
 * 識別子は自分の種類のdirectoryだけを指し、`Projects/SOL-N`のような取り違えは配信しない。
 */
export const SERVED_NAMESPACES = Object.freeze([
  Object.freeze({ pattern: /^SOL-[1-9][0-9]*$/, directory: 'Issues' }),
  Object.freeze({ pattern: /^P-SOL-[1-9][0-9]*$/, directory: 'Projects' }),
]);

function namespaceDirectory(id: string): string {
  const namespace = SERVED_NAMESPACES.find(({ pattern }) => pattern.test(id ?? ''));
  if (!namespace) throw new Error(`invalid Illustrate id: ${id}`);
  return namespace.directory;
}

function isServedId(id: string | undefined): id is string {
  return SERVED_NAMESPACES.some(({ pattern }) => pattern.test(id ?? ''));
}

const SENSITIVE_NAME_PATTERN =
  /(^|[._-])(env|secret|credential|credentials|private)([._-]|$)|\.(?:pem|key|p12|pfx)$/i;
const SERVED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.css',
  '.js',
  '.mjs',
  '.json',
  '.txt',
  '.csv',
  '.xml',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.avif',
  '.ico',
  '.woff',
  '.woff2',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
  '.pdf',
]);

/** 隠しfile・秘匿名ではない、配信してよいpathの1区切りか */
export function isServableName(segment: string): boolean {
  return (
    segment !== '' &&
    segment !== '.' &&
    segment !== '..' &&
    !segment.startsWith('.') &&
    !SENSITIVE_NAME_PATTERN.test(segment)
  );
}

/** HTMLをentryにできる拡張子か */
export function isHtmlExtension(extension: string): boolean {
  return extension === '.html' || extension === '.htm';
}

function pathSegments(relativeFile: string): string[] {
  if (
    typeof relativeFile !== 'string' ||
    relativeFile.length === 0 ||
    relativeFile.includes('\\') ||
    path.posix.isAbsolute(relativeFile)
  ) {
    throw new Error('Illustrate file must be a relative path');
  }
  const normalized = path.posix.normalize(relativeFile);
  if (normalized !== relativeFile || normalized === '.' || normalized.startsWith('../')) {
    throw new Error('Illustrate file path must not traverse directories');
  }
  const segments = normalized.split('/');
  if (!segments.every(isServableName)) {
    throw new Error('Illustrate file path contains a hidden or sensitive name');
  }
  return segments;
}

function assertInside(parent: string, child: string): void {
  const relative = path.relative(parent, child);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Illustrate file is outside the id directory');
  }
}

interface ServedFile {
  absolutePath: string;
  relativeFile: string;
  extension: string;
}

export function resolveServedFile({
  engineeringRoot,
  id,
  relativeFile,
  htmlOnly = false,
}: {
  engineeringRoot: string;
  id: string;
  relativeFile: string;
  htmlOnly?: boolean;
}): ServedFile {
  const directory = namespaceDirectory(id);
  const segments = pathSegments(relativeFile);
  const extension = path.extname(segments.at(-1) ?? '').toLowerCase();
  if (htmlOnly && !isHtmlExtension(extension)) {
    throw new Error('Illustrate entry file must be HTML');
  }
  if (!SERVED_EXTENSIONS.has(extension)) {
    throw new Error(`Illustrate does not serve ${extension || 'extensionless'} files`);
  }

  const root = realpathSync(path.resolve(engineeringRoot));
  const idDirectory = path.join(root, directory, id);
  const idStats = lstatSync(idDirectory);
  if (idStats.isSymbolicLink() || !idStats.isDirectory()) {
    throw new Error(`Illustrate directory is invalid: ${directory}/${id}`);
  }

  let current = idDirectory;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) throw new Error('Illustrate does not serve symlinks');
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new Error('Illustrate path contains a non-directory segment');
    }
    if (index === segments.length - 1 && !stats.isFile()) {
      throw new Error('Illustrate target is not a file');
    }
  }

  const absolutePath = realpathSync(current);
  assertInside(idDirectory, absolutePath);
  return { absolutePath, relativeFile: segments.join('/'), extension };
}

export function routeForServedFile(id: string, relativeFile: string): string {
  namespaceDirectory(id);
  const segments = pathSegments(relativeFile);
  return `/${[id, ...segments].map(encodeURIComponent).join('/')}`;
}

export function servedFileFromRequestUrl(
  requestUrl: string | undefined,
): { id: string; relativeFile: string } | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? '', 'http://localhost').pathname);
  } catch {
    return null;
  }
  if (pathname.endsWith('/')) return null;
  const [id, ...segments] = pathname.replace(/^\/+/, '').split('/');
  if (!isServedId(id) || segments.length === 0) return null;
  return { id, relativeFile: segments.join('/') };
}
