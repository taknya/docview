import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('./viewer.html', import.meta.url), 'utf8');

function faviconSvg(): string {
  const match = html.match(
    /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,([^"]+)">/,
  );
  assert.ok(match?.[1], 'viewer.htmlに、SVGのfaviconがありません');
  return decodeURIComponent(match[1]);
}

test('ビューアには、インラインSVGのfaviconが1つある', () => {
  assert.equal(html.match(/<link rel="icon"/g)?.length, 1);
  const svg = faviconSvg();
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32">/);
  assert.match(svg, /<\/svg>$/);
});

test('faviconは、ライトとダークで色が変わる（ビューアのaccentに合わせた青）', () => {
  const svg = faviconSvg();
  assert.match(svg, /\.b\{fill:#2b5fa8\}/);
  assert.match(svg, /\.l\{fill:#fff\}/);
  assert.match(
    svg,
    /@media\(prefers-color-scheme:dark\)\{\.b\{fill:#7fa8e6\}\.l\{fill:#161614\}\}/,
  );
});

test('faviconの図は、角丸の四角と、左の一覧・右の画面の2つの四角', () => {
  const svg = faviconSvg();
  assert.equal(svg.match(/<rect /g)?.length, 3);
  assert.match(svg, /<rect class="b" width="32" height="32" rx="7"\/>/);
  assert.match(
    svg,
    /<rect class="l" x="5" y="6" width="6" height="20" rx="1\.5" opacity="\.55"\/>/,
  );
  assert.match(svg, /<rect class="l" x="14" y="6" width="13" height="20" rx="1\.5"\/>/);
});

test('ライトの色は、ビューアのライトのaccent（--accent）と同じ', () => {
  assert.match(html, /--accent:#2b5fa8/);
  assert.match(html, /prefers-color-scheme:dark\)\{:root\{[^}]*--accent:#7fa8e6/);
});
