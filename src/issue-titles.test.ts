import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createIssueTitles, issueNumber } from './issue-titles.ts';

test('issueNumberは、SOLのissueの番号だけを返す（projectなどは返さない）', () => {
  assert.equal(issueNumber('SOL-1553'), 1553);
  assert.equal(issueNumber('P-SOL-5'), null);
  assert.equal(issueNumber('SOL-x'), null);
});

test('request済みのissueのタイトルを、まとめて取ってから返す。SOLのissue以外は取りに行かない', async () => {
  const calls: number[][] = [];
  const titles = createIssueTitles({
    source: async (numbers) => {
      calls.push([...numbers]);
      return new Map(numbers.map((number) => [number, `題${number}`]));
    },
  });
  assert.equal(titles.titleOf('SOL-1'), undefined);
  titles.request(['SOL-1', 'SOL-2', 'P-SOL-3']);
  await titles.settled();
  assert.deepEqual(calls, [[1, 2]]);
  assert.equal(titles.titleOf('SOL-1'), '題1');
  assert.equal(titles.titleOf('SOL-2'), '題2');
  assert.equal(titles.titleOf('P-SOL-3'), undefined);
  titles.request(['SOL-1']);
  await titles.settled();
  assert.equal(calls.length, 1);
});

test('取れなかったときは番号だけにして動き続け、間隔を置いてから取り直す', async () => {
  let now = 0;
  let calls = 0;
  let fail = true;
  const titles = createIssueTitles({
    now: () => now,
    retryMs: 60_000,
    source: async (numbers) => {
      calls += 1;
      if (fail) throw new Error('network');
      return new Map(numbers.map((number) => [number, `題${number}`]));
    },
  });
  titles.request(['SOL-1']);
  await titles.settled();
  assert.equal(titles.titleOf('SOL-1'), undefined);
  now = 30_000;
  titles.request(['SOL-1']);
  await titles.settled();
  assert.equal(calls, 1);
  fail = false;
  now = 61_000;
  titles.request(['SOL-1']);
  await titles.settled();
  assert.equal(calls, 2);
  assert.equal(titles.titleOf('SOL-1'), '題1');
});

test('取れたタイトルは10分たつと取り直し、取り直す間は前のタイトルを出す。Linearに無いissueは番号だけ', async () => {
  let now = 0;
  let version = 1;
  const titles = createIssueTitles({
    now: () => now,
    ttlMs: 600_000,
    source: async (numbers) =>
      new Map(
        numbers
          .filter((number) => number !== 9)
          .map((number) => [number, `題${number}-${version}`]),
      ),
  });
  titles.request(['SOL-1', 'SOL-9']);
  await titles.settled();
  assert.equal(titles.titleOf('SOL-1'), '題1-1');
  assert.equal(titles.titleOf('SOL-9'), undefined);
  version = 2;
  now = 599_000;
  titles.request(['SOL-1']);
  await titles.settled();
  assert.equal(titles.titleOf('SOL-1'), '題1-1');
  now = 601_000;
  titles.request(['SOL-1']);
  assert.equal(titles.titleOf('SOL-1'), '題1-1');
  await titles.settled();
  assert.equal(titles.titleOf('SOL-1'), '題1-2');
});

const SECRET = 'lin_api_SECRET_VALUE';

async function startFakeLinear(t: TestContext, titles: Record<number, string>) {
  const authorizations: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    authorizations.push(request.headers.authorization);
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
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, authorizations };
}

async function startRuntime(t: TestContext, engineeringRoot: string, env: NodeJS.ProcessEnv) {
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
  return `http://127.0.0.1:${port}`;
}

function engineering(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-titles-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'Engineering');
  for (const id of ['SOL-1', 'P-SOL-2']) {
    const directory = path.join(root, id === 'SOL-1' ? 'Issues' : 'Projects', id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'a.html'), '<!doctype html><title>図解</title>');
  }
  return root;
}

test('serverは、Linearから取ったissueのタイトルを`/__index.json`に入れ、keyをどこにも出さない', async (t) => {
  const linear = await startFakeLinear(t, { 1: '一番のissue' });
  const origin = await startRuntime(t, engineering(t), {
    LINEAR_API_KEY: SECRET,
    ILLUSTRATE_LINEAR_API_URL: linear.url,
  });

  let entries: { id: string; issueTitle?: string }[] = [];
  for (let attempt = 0; attempt < 50; attempt += 1) {
    entries = (await (await fetch(`${origin}/__index.json`)).json()) as typeof entries;
    if (entries.some((entry) => entry.issueTitle)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(entries.find((entry) => entry.id === 'SOL-1')?.issueTitle, '一番のissue');
  assert.equal(entries.find((entry) => entry.id === 'P-SOL-2')?.issueTitle, undefined);
  assert.deepEqual(linear.authorizations, [SECRET]);

  for (const route of ['/__index.json', '/', '/__viewer/model.js', '/__health']) {
    assert.equal((await (await fetch(`${origin}${route}`)).text()).includes(SECRET), false, route);
  }
});

test('keyが無いときも、serverは番号だけで一覧を返し続ける', async (t) => {
  const origin = await startRuntime(t, engineering(t), {});
  const entries = (await (await fetch(`${origin}/__index.json`)).json()) as {
    id: string;
    issueTitle?: string;
  }[];
  assert.deepEqual(entries.map((entry) => entry.id).sort(), ['P-SOL-2', 'SOL-1']);
  assert.equal(
    entries.every((entry) => entry.issueTitle === undefined),
    true,
  );
});

test('keyがserverに無くても、secret-run（keyを渡すcommand）の下の子processでタイトルを取れ、keyはどこにも出ない', async (t) => {
  const linear = await startFakeLinear(t, { 1: '子processで取った題' });
  const root = engineering(t);
  // `bin/secret-run -- <command>`と同じ形：`--`を外し、keyを環境に入れてcommandを動かす
  const secretRun = path.join(path.dirname(root), 'secret-run');
  writeFileSync(secretRun, `#!/bin/sh\nshift\nLINEAR_API_KEY=${SECRET} exec "$@"\n`);
  chmodSync(secretRun, 0o755);
  const origin = await startRuntime(t, root, {
    ILLUSTRATE_SECRET_RUN: secretRun,
    ILLUSTRATE_LINEAR_API_URL: linear.url,
  });

  let entries: { id: string; issueTitle?: string }[] = [];
  for (let attempt = 0; attempt < 80; attempt += 1) {
    entries = (await (await fetch(`${origin}/__index.json`)).json()) as typeof entries;
    if (entries.some((entry) => entry.issueTitle)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(entries.find((entry) => entry.id === 'SOL-1')?.issueTitle, '子processで取った題');
  assert.deepEqual(linear.authorizations, [SECRET]);
  assert.equal(JSON.stringify(entries).includes(SECRET), false);
});
