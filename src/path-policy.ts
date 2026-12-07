// Docviewが配信してよいfileの決まり。runtime directoryへcopyされ、runtime-server.tsから
// 単独で読まれるので、このfileはnodeの標準module以外をimportしない。

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * 配信する識別子の種類。設定の`namespaces`から、起動のたびに`setNamespaces`で渡される。
 * URLの先頭は識別子（例：`ABC-12`）そのもので、種類ごとに接頭辞と置き場のdirectoryを持つ。
 * 識別子は自分の種類のdirectoryだけを指し、別の種類のdirectoryに同じ名前があっても配信しない。
 */
export interface Namespace {
  /** 識別子の接頭辞（例：`ABC-`）。`<接頭辞><番号>`の形だけを識別子とする */
  prefix: string;
  /** 公開rootの中の置き場（例：`Issues`、入れ子は2階層まで：`Archive/Issues`） */
  directory: string;
  /** issue（Linearのissueに当たる）か、project */
  kind: 'issue' | 'project';
}

/**
 * 資料の箱（`<根>/Reports/<id>/`）。設定には書かない、docview自身の置き場。
 * 旧の名前`Docs`は、名前を変える間だけ読む（同じIDが両方にあれば`Reports`を優先する）。
 */
export const DOCS_DIRECTORY = 'Reports';
export const LEGACY_DOCS_DIRECTORY = 'Docs';
/** 資料のIDの文字。Crockford Base32の小文字（0-9とa-zから i・l・o・u を除いた32字） */
export const DOC_ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
export const DOC_ID_LENGTH = 6;
const DOC_ID_PATTERN = new RegExp(`^[${DOC_ID_ALPHABET}]{${DOC_ID_LENGTH}}$`);

interface CompiledNamespace {
  prefix: string;
  directory: string;
  kind: 'issue' | 'project' | 'doc';
  pattern: RegExp;
}

let namespaces: readonly CompiledNamespace[] | null = null;

export function setNamespaces(list: readonly Namespace[]): void {
  const docs = [DOCS_DIRECTORY, LEGACY_DOCS_DIRECTORY].map(
    (directory): CompiledNamespace =>
      Object.freeze({ prefix: '', directory, kind: 'doc', pattern: DOC_ID_PATTERN }),
  );
  namespaces = Object.freeze([
    ...list.map((namespace) => {
      if (
        !/^[A-Za-z0-9][A-Za-z0-9-]*-$/.test(namespace.prefix) ||
        !/^[^/\\.][^/\\]*(\/[^/\\.][^/\\]*)?$/.test(namespace.directory) ||
        (namespace.kind !== 'issue' && namespace.kind !== 'project')
      ) {
        throw new Error(`Docview namespace is invalid: ${JSON.stringify(namespace)}`);
      }
      return Object.freeze({
        ...namespace,
        pattern: new RegExp(`^${namespace.prefix}[1-9][0-9]*$`),
      });
    }),
    ...docs,
  ]);
}

/** 資料のID（6文字のCrockford Base32）か */
export function isDocId(id: string): boolean {
  return DOC_ID_PATTERN.test(id);
}

/** 設定された識別子の種類。`setNamespaces`の前は例外 */
export function servedNamespaces(): readonly CompiledNamespace[] {
  if (!namespaces) throw new Error('Docview namespaces are not configured');
  return namespaces;
}

/** 識別子の置き場の候補（資料のIDは、新旧の名前の順） */
function namespaceDirectories(id: string): string[] {
  const directories = servedNamespaces()
    .filter(({ pattern }) => pattern.test(id ?? ''))
    .map(({ directory }) => directory);
  if (directories.length === 0) throw new Error(`invalid Docview id: ${id}`);
  return directories;
}

function isServedId(id: string | undefined): id is string {
  return servedNamespaces().some(({ pattern }) => pattern.test(id ?? ''));
}

const SENSITIVE_NAME_PATTERN =
  /(^|[._-])(env|secret|credential|credentials|private)([._-]|$)|\.(?:pem|key|p12|pfx)$/i;
const SERVED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.md',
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

/** .md（読める形のHTMLにして配る）か */
export function isMarkdownExtension(extension: string): boolean {
  return extension === '.md';
}

function pathSegments(relativeFile: string): string[] {
  if (
    typeof relativeFile !== 'string' ||
    relativeFile.length === 0 ||
    relativeFile.includes('\\') ||
    path.posix.isAbsolute(relativeFile)
  ) {
    throw new Error('Docview file must be a relative path');
  }
  const normalized = path.posix.normalize(relativeFile);
  if (normalized !== relativeFile || normalized === '.' || normalized.startsWith('../')) {
    throw new Error('Docview file path must not traverse directories');
  }
  const segments = normalized.split('/');
  if (!segments.every(isServableName)) {
    throw new Error('Docview file path contains a hidden or sensitive name');
  }
  return segments;
}

function existsDirectory(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function assertInside(parent: string, child: string): void {
  const relative = path.relative(parent, child);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Docview file is outside the id directory');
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
  const directories = namespaceDirectories(id);
  const segments = pathSegments(relativeFile);
  const extension = path.extname(segments.at(-1) ?? '').toLowerCase();
  if (htmlOnly && !isHtmlExtension(extension)) {
    throw new Error('Docview entry file must be HTML');
  }
  if (!SERVED_EXTENSIONS.has(extension)) {
    throw new Error(`Docview does not serve ${extension || 'extensionless'} files`);
  }

  const root = realpathSync(path.resolve(engineeringRoot));
  const directory =
    directories.find((candidate) => existsDirectory(path.join(root, candidate, id))) ??
    directories[0];
  // 入れ子の置き場（`Archive/Issues`）の途中がsymlinkなら、外へ出られるので配らない
  let parent = root;
  for (const part of directory.split('/')) {
    parent = path.join(parent, part);
    if (lstatSync(parent).isSymbolicLink()) {
      throw new Error(`Docview directory is invalid: ${directory}/${id}`);
    }
  }
  const idDirectory = path.join(root, directory, id);
  const idStats = lstatSync(idDirectory);
  if (idStats.isSymbolicLink() || !idStats.isDirectory()) {
    throw new Error(`Docview directory is invalid: ${directory}/${id}`);
  }

  let current = idDirectory;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stats = lstatSync(current);
    if (stats.isSymbolicLink()) throw new Error('Docview does not serve symlinks');
    if (index < segments.length - 1 && !stats.isDirectory()) {
      throw new Error('Docview path contains a non-directory segment');
    }
    if (index === segments.length - 1 && !stats.isFile()) {
      throw new Error('Docview target is not a file');
    }
  }

  const absolutePath = realpathSync(current);
  assertInside(idDirectory, absolutePath);
  return { absolutePath, relativeFile: segments.join('/'), extension };
}

export function routeForServedFile(id: string, relativeFile: string): string {
  namespaceDirectories(id);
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

/**
 * 外付けHDDなどの制作dataの置き場。URLは`/data/<置き場>/<相対path>`で、置き場の名前と入口（symlinkでよい）の
 * 対応は設定の`dataRoots`が決める。写しは作らず、元の置き場のfileをそのまま配る。
 */
export type DataRoots = Record<string, string>;
const MOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** HDDから配るのは、音声・動画・画像だけ（HTML・JSON・台本などは配らない） */
const DATA_EXTENSIONS = new Set([
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
]);

/** `/data/<置き場>/<相対path>`のrequest URLから、置き場と相対pathを取り出す。形が違えばnull */
export function dataFileFromRequestUrl(
  requestUrl: string | undefined,
): { mount: string; relativeFile: string } | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(requestUrl ?? '', 'http://localhost').pathname);
  } catch {
    return null;
  }
  if (pathname.endsWith('/')) return null;
  const [data, mount, ...segments] = pathname.replace(/^\/+/, '').split('/');
  if (data !== 'data' || !MOUNT_NAME.test(mount ?? '') || segments.length === 0) return null;
  return { mount, relativeFile: segments.join('/') };
}

/**
 * 置き場の入口（symlinkでよい）の中のfileを、実体のpathへ解決する。
 * 実体は入口のlink先（realpath）の中に収まり、配ってよい名前と拡張子でなければ、投げる。
 */
export function resolveDataFile({
  dataRoots,
  mount,
  relativeFile,
}: {
  dataRoots: DataRoots;
  mount: string;
  relativeFile: string;
}): ServedFile {
  const entrance = Object.hasOwn(dataRoots, mount) ? dataRoots[mount] : undefined;
  if (!entrance || !path.isAbsolute(entrance)) {
    throw new Error(`Docview data mount is not configured: ${mount}`);
  }
  const segments = pathSegments(relativeFile);
  const extension = path.extname(segments.at(-1) ?? '').toLowerCase();
  if (!DATA_EXTENSIONS.has(extension)) {
    throw new Error(`Docview does not serve ${extension || 'extensionless'} data files`);
  }
  const root = realpathSync(entrance);
  if (!lstatSync(root).isDirectory()) throw new Error('Docview data mount is not a directory');
  const absolutePath = realpathSync(path.join(root, ...segments));
  assertInside(root, absolutePath);
  // 置き場の中の別名へのsymlinkでも、その先が配ってよい名前でなければ配らない
  const target = path.relative(root, absolutePath).split(path.sep);
  if (
    !target.every(isServableName) ||
    !DATA_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())
  ) {
    throw new Error('Docview data target is not servable');
  }
  if (!lstatSync(absolutePath).isFile()) throw new Error('Docview target is not a file');
  return { absolutePath, relativeFile: segments.join('/'), extension };
}

/** 外付けHDDがつながっているか（置き場の入口がすべて、実在するdirectoryに解決できるか。置き場が無ければtrue） */
export function dataMountsConnected(dataRoots: DataRoots): boolean {
  return Object.values(dataRoots).every((entrance) => {
    if (!entrance) return false;
    try {
      return lstatSync(realpathSync(entrance)).isDirectory();
    } catch {
      return false;
    }
  });
}
