// ビューアの見た目と動きを、実際のブラウザで確かめる。重いので`test:workspace`には入れず、
// `bin/npm run test:illustrate-viewer -w tools`で走らせる
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { chromium, type Page } from 'playwright';

const POLL_WAIT_MS = 9000;

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-e2e-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const engineeringRoot = path.join(base, 'Engineering');
  const write = (id: string, file: string, title: string, body = `<p>${title}</p>`) => {
    mkdirSync(path.join(engineeringRoot, 'Issues', id), { recursive: true });
    writeFileSync(
      path.join(engineeringRoot, 'Issues', id, file),
      `<!doctype html><title>${title}</title>${body}`,
    );
  };
  return { engineeringRoot, write };
}

/** つながっている外付けHDDの置き場。既定では、帯を出さないために使う */
function connectedDataRoots(t: TestContext) {
  const disk = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-disk-')));
  t.after(() => rmSync(disk, { recursive: true, force: true }));
  mkdirSync(path.join(disk, 'pipeline'));
  mkdirSync(path.join(disk, 'shorts'));
  mkdirSync(path.join(disk, 'issues'));
  return {
    pipeline: path.join(disk, 'pipeline'),
    shorts: path.join(disk, 'shorts'),
    issues: path.join(disk, 'issues'),
  };
}

async function startViewer(
  t: TestContext,
  engineeringRoot: string,
  env: NodeJS.ProcessEnv = {},
  dataRoots: Record<string, string> = connectedDataRoots(t),
) {
  const port = 52000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'runtime-server.ts')], {
    env: {
      ...process.env,
      LINEAR_API_KEY: '',
      ILLUSTRATE_SECRET_RUN: '',
      ...env,
      ILLUSTRATE_CONFIG: JSON.stringify({
        schemaVersion: 3,
        serviceId: 'sapilio.illustrate',
        host: '127.0.0.1',
        port,
        engineeringRoot,
        healthPath: '/__health',
        dataRoots,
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

test('外付けHDDがつながっていないと上部に帯が出て、つなぐと消え、外すとまた出る', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const disk = path.join(path.dirname(engineeringRoot), 'sapilio-data');
  const dataRoots = {
    pipeline: path.join(disk, 'pipeline'),
    shorts: path.join(disk, 'shorts'),
    issues: path.join(disk, 'issues'),
  };
  const viewer = await startViewer(t, engineeringRoot, {}, dataRoots);
  const page = await viewer.open({ width: 940, height: 700 });
  const hdd = page.locator('#hdd');

  await hdd.waitFor({ state: 'visible' });
  assert.match(
    await hdd.innerText(),
    /外付けHDDがつながっていません\s*音声・動画の一部は再生できません。つなぐと、この帯は消えます。/,
  );
  const bar = await box(page, '.bar');
  const strip = await box(page, '#hdd');
  assert.ok(strip.y >= bar.y + bar.height - 1, '帯がバーの下（本文の上）に出ていない');

  mkdirSync(dataRoots.pipeline, { recursive: true });
  mkdirSync(dataRoots.shorts, { recursive: true });
  mkdirSync(dataRoots.issues, { recursive: true });
  await hdd.waitFor({ state: 'hidden', timeout: POLL_WAIT_MS });
  rmSync(disk, { recursive: true });
  await hdd.waitFor({ state: 'visible', timeout: POLL_WAIT_MS });
});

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

const railWidth = async (page: Page) => Math.round((await box(page, '.rail')).width);

// 境目（`#grip`）の中心。ここを掴んで動かす
async function gripPoint(page: Page) {
  const grip = await box(page, '#grip');
  return { x: grip.x + grip.width / 2, y: grip.y + 200 };
}

test('境目をドラッグすると幅が変わり、200px未満には縮まず480pxを超えて広がらず、ダブルクリックで280pxに戻り、再読み込みしても覚えている', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  assert.equal(await railWidth(page), 280);

  const from = await gripPoint(page);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(350, from.y, { steps: 4 });
  assert.equal(await railWidth(page), 350);
  await page.mouse.move(150, from.y, { steps: 4 });
  assert.equal(await railWidth(page), 200);
  await page.mouse.move(900, from.y, { steps: 4 });
  assert.equal(await railWidth(page), 480);
  await page.mouse.move(360, from.y, { steps: 4 });
  await page.mouse.up();
  assert.equal(await railWidth(page), 360);

  await page.reload();
  await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
  assert.equal(await railWidth(page), 360);

  await page.locator('#grip').dblclick();
  assert.equal(await railWidth(page), 280);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
  assert.equal(await railWidth(page), 280);
});

test('120px未満まで引くとその場で閉じ、引き戻すと開き、閉じたまま離すと閉じたままで、◧で閉じる前の幅に開き直す', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  const closed = () => page.locator('#viewer').evaluate((el) => el.classList.contains('collapsed'));

  const from = await gripPoint(page);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(330, from.y, { steps: 3 });
  await page.mouse.move(100, from.y, { steps: 5 });
  assert.equal(await closed(), true);
  assert.equal(Math.round((await box(page, 'iframe')).width), 1000);
  await page.mouse.move(300, from.y, { steps: 5 });
  assert.equal(await closed(), false);
  assert.equal(await railWidth(page), 300);
  await page.mouse.move(60, from.y, { steps: 5 });
  await page.mouse.up();
  assert.equal(await closed(), true);

  await page.reload();
  await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
  assert.equal(await closed(), true);
  assert.equal(await page.locator('#grip').isVisible(), false);

  await page.click('#toggle');
  assert.equal(await closed(), false);
  const reopened = await railWidth(page);
  assert.ok(reopened >= 200 && reopened <= 480, `閉じる前の幅で開かない: ${reopened}`);
});

test('境目はキーボードでも動き、閉じているときと幅700px以下では出ない', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  const grip = page.getByRole('separator', { name: 'サイドバーの幅' });

  await grip.focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await railWidth(page), 296);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await railWidth(page), 264);
  await page.keyboard.press('Home');
  assert.equal(await railWidth(page), 200);
  assert.equal(await grip.getAttribute('aria-valuenow'), '200');
  await page.keyboard.press('End');
  assert.equal(await railWidth(page), 480);
  assert.equal(await grip.getAttribute('aria-valuemin'), '200');
  assert.equal(await grip.getAttribute('aria-valuemax'), '480');

  await page.click('#toggle');
  assert.equal(await grip.isVisible(), false);
  await page.click('#toggle');
  assert.equal(await grip.isVisible(), true);

  const narrow = await viewer.open({ width: 420, height: 700 });
  assert.equal(await narrow.locator('#grip').isVisible(), false);
});

test('見ているファイルが書き換わるとバナーなしでその場で最新になりスクロール位置を保ち、別のファイルが届くとバナーで知らせるだけで切り替えない', async (t) => {
  const { engineeringRoot, write } = setup(t);
  const tall = (version: string) =>
    `<p id="v">${version}</p>${Array.from({ length: 80 }, (_, i) => `<p>${i}</p>`).join('')}`;
  write('SOL-1', 'a.html', '図解A', tall('版1'));
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 600 });
  const frame = page.frameLocator('#frame');
  await frame.locator('#v').waitFor();
  assert.equal(await frame.locator('#v').innerText(), '版1');
  await page
    .locator('#frame')
    .evaluate((el) => (el as HTMLIFrameElement).contentWindow?.scrollTo(0, 300));
  const before = await page
    .locator('#frame')
    .evaluate((el) => (el as HTMLIFrameElement).contentWindow?.scrollY);
  assert.equal(before, 300);

  write('SOL-1', 'a.html', '図解A', tall('版2'));
  await page.waitForFunction(
    () =>
      (document.getElementById('frame') as HTMLIFrameElement).contentDocument?.getElementById('v')
        ?.textContent === '版2',
    undefined,
    { timeout: POLL_WAIT_MS },
  );
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#banner').isVisible(), false);
  assert.equal(
    await page.locator('#frame').evaluate((el) => (el as HTMLIFrameElement).contentWindow?.scrollY),
    300,
  );

  write('SOL-2', 'b.html', '図解B');
  await page.locator('#banner').waitFor({ state: 'visible', timeout: POLL_WAIT_MS });
  assert.equal(await page.locator('#frame').getAttribute('src'), '/SOL-1/a.html');
});

for (const mode of [
  { name: '幅だけ変えた後', to: 350 },
  { name: '閉じた後', to: 60 },
]) {
  test(`境目をドラッグして${mode.name}も、本文のiframeの上でホイールを回すとスクロールする`, async (t) => {
    const { engineeringRoot, write } = setup(t);
    write(
      'SOL-1',
      'a.html',
      '図解A',
      Array.from({ length: 120 }, (_, i) => `<p>${i}</p>`).join(''),
    );
    const viewer = await startViewer(t, engineeringRoot);
    const page = await viewer.open({ width: 1000, height: 600 });

    const from = await gripPoint(page);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(mode.to, from.y, { steps: 6 });
    await page.mouse.up();

    await page.mouse.move(600, 300);
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(
      () =>
        ((document.getElementById('frame') as HTMLIFrameElement).contentWindow?.scrollY ?? 0) > 0,
      undefined,
      { timeout: 3000 },
    );
  });
}

async function startFakeLinear(t: TestContext, titles: Record<number, string>) {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const numbers = [...String(JSON.parse(body).query).matchAll(/\d+/g)].map((m) => Number(m[0]));
      const nodes = Object.entries(titles)
        .filter(([number]) => numbers.includes(Number(number)))
        .map(([number, title]) => ({ number: Number(number), title }));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: { issues: { nodes } } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const MINUTE = 60 * 1000;
function touch(engineeringRoot: string, id: string, file: string, minutesAgo: number) {
  const time = new Date(Date.now() - minutesAgo * MINUTE);
  utimesSync(path.join(engineeringRoot, 'Issues', id, file), time, time);
}

test('左パネルの見出しは、「SOL-」と「N件」を出さず、薄い番号・issueのタイトル・「N分前」を出し、行の時刻も「N分前」で出す', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1553', 'a.html', '図解A');
  write('SOL-1553', 'b.html', '図解B');
  touch(engineeringRoot, 'SOL-1553', 'a.html', 5);
  touch(engineeringRoot, 'SOL-1553', 'b.html', 125);
  const longTitle = 'とても長いissueのタイトル。'.repeat(8);
  const url = await startFakeLinear(t, { 1553: longTitle });
  const viewer = await startViewer(t, engineeringRoot, {
    LINEAR_API_KEY: 'test-key',
    ILLUSTRATE_LINEAR_API_URL: url,
  });
  const page = await viewer.open({ width: 1000, height: 700 });
  const head = page.locator('.grp > .h').first();
  await page.waitForFunction(() => document.querySelector('.grp > .h .tt'), undefined, {
    timeout: POLL_WAIT_MS,
  });

  assert.equal((await head.locator('.no').innerText()).trim(), '1553');
  assert.equal((await head.locator('.tt').innerText()).trim(), longTitle);
  assert.equal(await head.locator('.tt').getAttribute('title'), longTitle);
  assert.equal(await head.locator('.ago').innerText(), '5分前');
  const railText = await page.locator('.rail').innerText();
  assert.equal(railText.includes('SOL-'), false);
  assert.equal(/\d+件/.test(railText), false);
  // タイトルは2行で切る
  const lines = await head.locator('.tt').evaluate((el) => {
    const style = getComputedStyle(el);
    return Math.round(el.getBoundingClientRect().height / Number.parseFloat(style.lineHeight));
  });
  assert.equal(lines, 2);
  const rows = page.locator('.f small');
  assert.equal(await rows.nth(0).innerText(), '5分前');
  assert.equal(await rows.nth(1).innerText(), '2時間前');
});

test('issueのタイトルが取れないときは、番号だけを出す', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1553', 'a.html', '図解A');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  const head = page.locator('.grp > .h').first();
  assert.equal((await head.locator('.no').innerText()).trim(), '1553');
  assert.equal(await head.locator('.tt').count(), 0);
});

const dots = (page: Page, scope = '.rail') => page.locator(`${scope} .dot`);

test('更新のドット：初めて開いたときは付かず、別の図解の書き換え・新しい図解で行と見出しに付き、数や文字は出ず、開くと消え、再読み込みしても残る', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A');
  write('SOL-2', 'b.html', '図解B');
  touch(engineeringRoot, 'SOL-1', 'a.html', 1);
  touch(engineeringRoot, 'SOL-2', 'b.html', 30);
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  assert.equal(await dots(page).count(), 0);

  write('SOL-2', 'b.html', '図解B');
  write('SOL-3', 'c.html', '図解C');
  await page.waitForFunction(
    () => document.querySelectorAll('.grp > .h .dot').length === 2,
    undefined,
    {
      timeout: POLL_WAIT_MS,
    },
  );
  const heads = page.locator('.grp > .h');
  const marked = async () =>
    (await heads.evaluateAll((els) =>
      els.map((el) => [el.querySelector('.no')?.textContent, !!el.querySelector('.dot')]),
    )) as [string, boolean][];
  assert.deepEqual(
    (await marked())
      .filter(([, dot]) => dot)
      .map(([id]) => id)
      .sort(),
    ['2', '3'],
  );
  // 数や文字は出ない
  assert.equal(await dots(page).first().innerText(), '');
  assert.equal(await dots(page).first().getAttribute('aria-label'), '更新');

  await page.reload();
  await page.waitForFunction(() => document.querySelector('iframe')?.getAttribute('src'));
  await page.waitForFunction(
    () => document.querySelectorAll('.grp > .h .dot').length === 2,
    undefined,
    {
      timeout: POLL_WAIT_MS,
    },
  );

  // 開くと、行のドットも、中の更新が無くなった見出しのドットも消える。別のissueのドットは残る
  await heads.filter({ hasText: '2' }).first().click();
  assert.equal(await page.locator('.f .dot').count(), 1);
  await page.locator('.f', { hasText: '図解B' }).click();
  assert.equal(await page.locator('.f .dot').count(), 0);
  assert.deepEqual(
    (await marked()).filter(([, dot]) => dot).map(([id]) => id),
    ['3'],
  );
});

test('更新のドット：いま見ている図解が書き換わっても付かない', async (t) => {
  const { engineeringRoot, write } = setup(t);
  write('SOL-1', 'a.html', '図解A', '<p id="v">版1</p>');
  const viewer = await startViewer(t, engineeringRoot);
  const page = await viewer.open({ width: 1000, height: 700 });
  await page.frameLocator('#frame').locator('#v').waitFor();

  write('SOL-1', 'a.html', '図解A', '<p id="v">版2</p>');
  await page.waitForFunction(
    () =>
      (document.getElementById('frame') as HTMLIFrameElement).contentDocument?.getElementById('v')
        ?.textContent === '版2',
    undefined,
    { timeout: POLL_WAIT_MS },
  );
  await page.waitForTimeout(500);
  assert.equal(await dots(page).count(), 0);
});
