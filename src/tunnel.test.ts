import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { LocalState } from '@sapilio/dev';
import { fakeNgrok } from '@sapilio/dev/fake-ngrok';

import { OAUTH_POLICY, TUNNEL_DOMAIN, writeIllustrateConfig } from './fixtures/tunnel-config.ts';
import { illustratePaths } from './service.ts';
import { publishIllustrate, unpublishIllustrate } from './tunnel.ts';

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-tunnel-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const localState = new LocalState(path.join(base, 'local-state'));
  return { base, localState, fake: fakeNgrok() };
}

function record(localState: LocalState) {
  const file = illustratePaths(localState).tunnelRecord;
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

test('publishは設定のdomainとTraffic Policy、Illustrateのhostとportからupstreamを作ってtunnelを起こし、記録を残す', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base);

  const published = await publishIllustrate({ localState }, fake.ngrok);

  assert.equal(published.action, 'start');
  assert.equal(published.url, `https://${TUNNEL_DOMAIN}`);
  assert.equal(fake.spawned.length, 1);
  const [spawn] = fake.spawned;
  assert.equal(spawn?.domain, TUNNEL_DOMAIN);
  assert.equal(spawn?.upstream, 'http://127.0.0.1:41783');
  assert.deepEqual(
    JSON.parse(readFileSync(String(spawn?.trafficPolicyFile), 'utf8')),
    OAUTH_POLICY,
  );
  assert.deepEqual(Object.keys(record(localState)).sort(), [
    'domain',
    'nonce',
    'pid',
    'role',
    'upstream',
  ]);
  assert.equal(record(localState).domain, TUNNEL_DOMAIN);
});

test('publishは、動いているtunnelを使い回して二重に起こさない', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base);
  const first = await publishIllustrate({ localState }, fake.ngrok);

  const second = await publishIllustrate({ localState }, fake.ngrok);

  assert.equal(second.action, 'reuse');
  assert.equal(second.tunnel.pid, first.tunnel.pid);
  assert.equal(fake.spawned.length, 1);
  assert.deepEqual(fake.killed, []);
});

test('publishは、Google OAuthのallow-listが無ければ何も起こさず止まる', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base, {
    trafficPolicy: { on_http_request: [{ actions: [{ type: 'deny' }] }] },
  });

  await assert.rejects(publishIllustrate({ localState }, fake.ngrok), /Google OAuth allow-list/u);

  assert.equal(fake.spawned.length, 0);
  assert.equal(record(localState), null);
});

test('publishは、設定にtunnelが無ければ設定fileの置き場を案内して止まる', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base, { tunnel: false });

  await assert.rejects(
    publishIllustrate({ localState }, fake.ngrok),
    (error: Error) =>
      error.message.includes('tunnel is not configured') &&
      error.message.includes(illustratePaths(localState).config),
  );
  assert.equal(fake.spawned.length, 0);
});

test('unpublishは、動いているtunnelを止めて記録を消す', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base);
  const published = await publishIllustrate({ localState }, fake.ngrok);

  const unpublished = await unpublishIllustrate({ localState }, fake.ngrok);

  assert.equal(unpublished.stopped, true);
  assert.deepEqual(fake.killed, [published.tunnel.pid]);
  assert.equal(record(localState), null);
});

test('unpublishは、公開していなければ何もせず成功する', async (t) => {
  const { base, localState, fake } = setup(t);
  writeIllustrateConfig(localState, base);

  const unpublished = await unpublishIllustrate({ localState }, fake.ngrok);

  assert.equal(unpublished.stopped, false);
  assert.deepEqual(fake.killed, []);
});
