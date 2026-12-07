// .mdを読める形（HTML）にして出す。runtime directoryへcopyされ、単独で動くので、標準moduleと
// 同じdirectoryのfile（変換の部品`marked.js`）だけをimportする。

import { marked } from './marked.js';

/** .mdの題：最初の「# 見出し」（コードの囲みの中は除く）。無ければundefined */
export function markdownTitle(source: string): string | undefined {
  let fence: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (marker) {
      fence = fence === null ? marker : fence === marker ? null : fence;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^#[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)?.[1];
    if (heading) return heading.replace(/[`*_]/g, '').trim() || undefined;
  }
  return undefined;
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d2024;--mut:#6b7078;--line:#e1e4e8;--code:#f4f5f7;--acc:#2f5bd3}
@media (prefers-color-scheme:dark){:root{--bg:#15171a;--fg:#e8eaed;--mut:#9aa0a6;--line:#2e3238;--code:#1f2227;--acc:#8ab4f8}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.75 -apple-system,"Hiragino Sans",sans-serif;overflow-wrap:anywhere}
main{max-width:760px;margin:0 auto;padding:24px 16px 64px}
h1,h2,h3,h4{line-height:1.4;margin:1.6em 0 .5em}
h1{font-size:1.7em;margin-top:.2em}
h2{font-size:1.35em;border-bottom:1px solid var(--line);padding-bottom:.2em}
h3{font-size:1.1em}
a{color:var(--acc)}
p,ul,ol,pre,table,blockquote{margin:.8em 0}
code{font:.9em ui-monospace,Menlo,monospace;background:var(--code);border-radius:4px;padding:.1em .35em}
pre{background:var(--code);border-radius:8px;padding:12px 14px;overflow:auto}
pre code{background:none;padding:0;overflow-wrap:normal}
blockquote{margin-left:0;padding:.1em 1em;border-left:4px solid var(--line);color:var(--mut)}
table{border-collapse:collapse;display:block;overflow:auto;max-width:100%}
th,td{border:1px solid var(--line);padding:6px 10px;text-align:left}
th{background:var(--code)}
img{max-width:100%;height:auto}
hr{border:0;border-top:1px solid var(--line);margin:1.6em 0}
`;

/** .mdの中身から、単体で開けるHTMLの頁を作る（題が無ければ`fallbackTitle`） */
export function markdownPage(source: string, fallbackTitle: string): string {
  const body = marked.parse(source, { async: false, gfm: true });
  const title = markdownTitle(source) ?? fallbackTitle;
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>
${body}
</main></body></html>
`;
}
