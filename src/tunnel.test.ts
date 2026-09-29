import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { LocalState, readTunnel } from '@sapilio/dev';
import { DOMAINS, fakeNgrok, writeTunnelConfig } from '@sapilio/dev/fake-ngrok';

import { publishIllustrate, unpublishIllustrate } from './tunnel.ts';

function setup(t: TestContext) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'sapilio-illustrate-tunnel-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const localState = new LocalState(path.join(base, 'local-state'));
  return { localState, fake: fakeNgrok() };
}

test('publishはIllustrateのtunnelを起こし、記録を残す', async (t) => {
  const { localState, fake } = setup(t);
  writeTunnelConfig(localState);

  const published = await publishIllustrate({ localState }, fake.ngrok);

  assert.equal(published.action, 'start');
  assert.equal(published.url, `https://${DOMAINS.illustrate}`);
  assert.equal(fake.spawned.length, 1);
  assert.equal(fake.spawned[0]?.domain, DOMAINS.illustrate);
  assert.equal(fake.spawned[0]?.upstream, 'http://127.0.0.1:41783');
  assert.equal(readTunnel(localState, 'illustrate')?.domain, DOMAINS.illustrate);
});

test('publishは、動いているtunnelを使い回して二重に起こさない', async (t) => {
  const { localState, fake } = setup(t);
  writeTunnelConfig(localState);
  const first = await publishIllustrate({ localState }, fake.ngrok);

  const second = await publishIllustrate({ localState }, fake.ngrok);

  assert.equal(second.action, 'reuse');
  assert.equal(second.tunnel.pid, first.tunnel.pid);
  assert.equal(fake.spawned.length, 1);
  assert.deepEqual(fake.killed, []);
});

test('publishは、Google OAuthのallow-listが無ければ何も起こさず止まる', async (t) => {
  const { localState, fake } = setup(t);
  writeTunnelConfig(localState, { on_http_request: [{ actions: [{ type: 'deny' }] }] });

  await assert.rejects(publishIllustrate({ localState }, fake.ngrok), /Google OAuth allow-list/u);

  assert.equal(fake.spawned.length, 0);
  assert.equal(readTunnel(localState, 'illustrate'), null);
});

test('unpublishは、動いているtunnelを止めて記録を消す', async (t) => {
  const { localState, fake } = setup(t);
  writeTunnelConfig(localState);
  const published = await publishIllustrate({ localState }, fake.ngrok);

  const unpublished = await unpublishIllustrate({ localState }, fake.ngrok);

  assert.equal(unpublished.stopped, true);
  assert.deepEqual(fake.killed, [published.tunnel.pid]);
  assert.equal(readTunnel(localState, 'illustrate'), null);
});

test('unpublishは、公開していなければ何もせず成功する', async (t) => {
  const { localState, fake } = setup(t);
  writeTunnelConfig(localState);

  const unpublished = await unpublishIllustrate({ localState }, fake.ngrok);

  assert.equal(unpublished.stopped, false);
  assert.deepEqual(fake.killed, []);
});
