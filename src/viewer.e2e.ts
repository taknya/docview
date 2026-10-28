// ビューアの見た目と動きを、実際のブラウザで確かめる。重いので`test:workspace`には入れず、
// `bin/npm run test:illustrate-viewer -w tools`で走らせる
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { chromium, type Page } from 'playwright';

const POLL_WAIT_MS = 9000;

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-e2e-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const engineeringRoot = path.join(base, 'Engineering');
  const write = (id: string, file: string, title: string) => {
    mkdirSync(path.join(engineeringRoot, 'Issues', id), { recursive: true });
    writeFileSync(
      path.join(engineeringRoot, 'Issues', id, file),
      `<!doctype html><title>${title}</title><p>${title}</p>`,
    );
  };
  return { engineeringRoot, write };
}

async function startViewer(t: TestContext, engineeringRoot: string) {
  const port = 52000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'runtime-server.ts')], {
    env: {
      ...process.env,
      ILLUSTRATE_CONFIG: JSON.stringify({
        schemaVersion: 3,
        serviceId: 'sapilio.illustrate',
        host: '127.0.0.1',
        port,
        engineeringRoot,
        healthPath: '/__health',
      }),
      ILLUSTRATE_SOURCE_TREE_SHA: 'a'.repeat(40),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGTERM'));
  await new Promise((resolve, reject) => {
    child.stdout?.once('data', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`runtime exited before start: ${code}`)));
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const open = async (size: { width: number; height: number }) => {
    const page = await browser.newPage({ viewport: size });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
    return page;
  };
  return { open };
}

const box = async (page: Page, selector: string) => {
  const found = await page.locator(selector).boundingBox();
  assert.ok(found, `${selector}が表示されていない`);
  return found;
};

for (const size of [
  { width: 940, height: 700 },
  { width: 420, height: 700 },
]) {
  test(`幅${size.width}pxで、サイドバーを閉じると本文が全幅・残りの高さで表示され、開くと元に戻り、再読み込みしても閉じたまま表示される`, async (t) => {
    const { engineeringRoot, write } = setup(t);
    write('SOL-1', 'a.html', '図解A');
    const viewer = await startViewer(t, engineeringRoot);
    const page = await viewer.open(size);

    await page.click('#toggle');
    const closed = await box(page, 'iframe');
    assert.equal(Math.round(closed.width), size.width);
    const bar = await box(page, '.bar');
    assert.equal(Math.round(bar.width), size.width);
    assert.ok(closed.height >= size.height - bar.height - 2, `高さが足りない: ${closed.height}`);

    await page.reload();
    await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
    assert.equal(Math.round((await box(page, 'iframe')).width), size.width);

    await page.click('#toggle');
    if (size.width > 700) {
      assert.equal(Math.round((await box(page, '.rail')).width), 280);
      assert.equal(Math.round((await box(page, 'iframe')).width), size.width - 280);
    } else {
      assert.ok((await box(page, '.rail')).height > 0);
    }
  });
}

test('バーに「最新」ボタンは無く、「単独で開く」は28pxのアイコンのボタンで、別タブで開く', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 940, height: 700 });

  assert.equal(await page.locator('#latest').count(), 0);
  assert.equal((await page.locator('.bar').innerText()).includes('最新'), false);
  const open = page.getByRole('link', { name: '単独で開く' });
  assert.equal(((await open.innerText()) ?? '').trim(), '');
  const size = await open.boundingBox();
  assert.equal(Math.round(size?.width ?? 0), 28);
  assert.equal(Math.round(size?.height ?? 0), 28);
  assert.equal(await open.getAttribute('target'), '_blank');
  assert.equal(await open.getAttribute('href'), '/SOL-1/a.html');
});

test('新しい図解が届くと本文の上にバナーが重なって出て、本文は動かず、見る・×を押すまで残る', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 940, height: 700 });
  const before = await box(page, 'iframe');
  const banner = page.locator('#banner');
  assert.equal(await banner.isVisible(), false);

  write('SOL-2', 'b.html', '図解B');
  await banner.waitFor({ state: 'visible', timeout: POLL_WAIT_MS });
  assert.match(await banner.innerText(), /新しい図解/);
  // 題は読み終わった次の検知で入るので、題が出るまで待つ
  await page.waitForFunction(
    () => document.getElementById('banner')?.textContent?.includes('SOL-2 · 図解B'),
    undefined,
    { timeout: POLL_WAIT_MS },
  );
  assert.deepEqual(await box(page, 'iframe'), before);
  const over = await banner.boundingBox();
  assert.ok(
    over && over.y < before.y + before.height && over.y >= before.y - 1,
    '本文に重なっていない',
  );

  // ×で閉じたら、次の検知でも戻らない
  await page.getByRole('button', { name: '閉じる' }).click();
  await banner.waitFor({ state: 'hidden' });
  await page.waitForTimeout(POLL_WAIT_MS);
  assert.equal(await banner.isVisible(), false);

  // 更に届けたら、また出る。何も押さなければ残り、見るで開いて消える
  write('SOL-3', 'c.html', '図解C');
  await banner.waitFor({ state: 'visible', timeout: POLL_WAIT_MS });
  await page.waitForTimeout(POLL_WAIT_MS);
  assert.equal(await banner.isVisible(), true);
  await page.getByRole('button', { name: '見る' }).click();
  await banner.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('iframe').getAttribute('src'), '/SOL-3/c.html');
});
