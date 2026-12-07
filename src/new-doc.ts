// `docview new`：資料の箱（`<根>/Reports/<id>/`。名前を変える前の根は`Docs`）を作り、`<page>.html`の雛形を置く（index.htmlは作らない）。
// IDは暗号の乱数で作り、箱を「無いときだけ作る」（mkdirがEEXISTなら作り直す）ので、数える所も、serverも要らない。

import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  DOC_ID_ALPHABET,
  DOC_ID_LENGTH,
  DOCS_DIRECTORY,
  isServableName,
  LEGACY_DOCS_DIRECTORY,
} from './path-policy.ts';

const MAX_ATTEMPTS = 20;

/** 6文字のID。256は32で割り切れるので、バイトの下位5bitを字にしても偏らない */
export function generateDocId(bytes: (size: number) => Uint8Array = randomBytes): string {
  return Array.from(bytes(DOC_ID_LENGTH), (byte) => DOC_ID_ALPHABET[byte & 31]).join('');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function docTemplate(title: string, refs: readonly string[]): string {
  const metas = refs.map((ref) => `<meta name="docview:ref" content="${escapeHtml(ref)}">\n`).join('');
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
${metas}</head><body>
<h1>${escapeHtml(title)}</h1>
</body></html>
`;
}

function isDirectory(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 箱を作る置き場。`Reports`を使う。旧の`Docs`だけがある根（名前を変える前）は、`Docs`のまま作る */
function docsDirectory(engineeringRoot: string): string {
  const legacyOnly =
    !isDirectory(path.join(engineeringRoot, DOCS_DIRECTORY)) &&
    isDirectory(path.join(engineeringRoot, LEGACY_DOCS_DIRECTORY));
  return path.join(engineeringRoot, legacyOnly ? LEGACY_DOCS_DIRECTORY : DOCS_DIRECTORY);
}

/** `--page`の名前を、箱の直下のファイル名（`<名前>.html`）にする。拡張子`.html`は付けても付けなくてもよい */
export function pageFileName(page: string | undefined): string {
  const name = (page ?? '').trim().replace(/\.html?$/i, '');
  if (!name) {
    throw new Error('--page is required（資料の名前を付ける。例：--page 2-no-index）');
  }
  if (/[\\/]/.test(name) || !isServableName(`${name}.html`)) {
    throw new Error(`--page is invalid: ${page}（/・\\・先頭の.は使えない）`);
  }
  return `${name}.html`;
}

export function createDoc({
  engineeringRoot,
  title,
  page,
  refs = [],
  idSource = generateDocId,
}: {
  engineeringRoot: string;
  title: string;
  page: string;
  refs?: readonly string[];
  idSource?: () => string;
}): { id: string; dir: string; file: string } {
  const cleanTitle = title.replace(/\s+/g, ' ').trim();
  if (!cleanTitle) throw new Error('--title is required');
  const file = pageFileName(page);
  const cleanRefs = refs.map((ref) => ref.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const docs = docsDirectory(engineeringRoot);
  mkdirSync(docs, { recursive: true });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const id = idSource();
    const dir = path.join(docs, id);
    try {
      mkdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    writeFileSync(path.join(dir, file), docTemplate(cleanTitle, cleanRefs), { flag: 'wx' });
    return { id, dir, file };
  }
  throw new Error('資料のIDを作れませんでした（箱が重なり続けました）');
}
