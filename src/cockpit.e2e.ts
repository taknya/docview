import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright';

for (const width of [1440, 420]) {
  test(`幅${width}pxで資料を全面に開き、閉じると決定カードに戻る`, async (t) => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 700 } });
    await page.route('http://cockpit.test/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/__cockpit') {
        await route.fulfill({
          contentType: 'text/html',
          body: readFileSync(new URL('./cockpit.html', import.meta.url)),
        });
      } else if (pathname === '/__cockpit/model.js') {
        await route.fulfill({
          contentType: 'text/javascript',
          body: readFileSync(new URL('./cockpit-model.js', import.meta.url)),
        });
      } else if (pathname === '/__cockpit/manifest') {
        await route.fulfill({ json: { files: [{ name: 'a-1.json', mtimeMs: 1 }], notes: [] } });
      } else if (pathname === '/P-SOL-15/decisions/a-1.json') {
        await route.fulfill({
          json: {
            item: 1,
            owner: 'Sapilio',
            ask: 'どちらにしますか？',
            options: [{ name: 'A' }, { name: 'B' }],
            see: [{ name: '資料', src: '/SOL-1/spec.html' }],
          },
        });
      } else {
        await route.fulfill({ contentType: 'text/html', body: '<p>資料本文</p>' });
      }
    });
    await page.goto('http://cockpit.test/__cockpit');
    await page.getByRole('button', { name: /資料.*開く/ }).click();
    const panel = await page.locator('.panel').boundingBox();
    assert.ok(panel);
    assert.deepEqual(panel, { x: 0, y: 0, width, height: 700 }, '資料は一覧列を含む画面全体を覆う');
    assert.equal(
      await page.evaluate(() => document.elementFromPoint(10, 10)?.closest('.panel') !== null),
      true,
    );
    await page.getByRole('button', { name: '閉じる ×' }).click();
    assert.equal(await page.locator('.panel').count(), 0);
    assert.equal(await page.getByRole('heading', { name: 'どちらにしますか？' }).isVisible(), true);
    if (width > 860) assert.equal(await page.locator('.rail').isVisible(), true);
  });
}
