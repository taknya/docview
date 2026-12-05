// Docviewの外部公開。ngrokのtunnelの設定は設定（`~/.config/docview/config.json`）の`tunnel`（domainとTraffic Policy）、
// upstreamはDocviewの`host`・`port`から作る。公開にはGoogle OAuthのallow-listを要り、無ければtunnelを起こさない。

import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, openSync, rmSync } from 'node:fs';

import {
  createNgrok,
  isNgrokRunning,
  launchNgrok,
  type Ngrok,
  readJsonFile,
  stopNgrokRecord,
  type TunnelState,
} from './platform.ts';
import { createLaunchd, type JobSpec } from './launchd.ts';
import type { Settings } from './settings.ts';

import { type DocviewConfig, docviewPaths, loadDocviewConfig } from './service.ts';

const ROLE = 'docview';
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;

/** Google OAuthで入らせ、許したemail以外を拒むTraffic Policyか。外へ出す前にこれを要る */
function hasGoogleAllowList(policy: unknown): boolean {
  const rules = (policy as { on_http_request?: unknown } | null)?.on_http_request;
  if (!Array.isArray(rules)) return false;
  const actions = (rule: { actions?: unknown }) =>
    Array.isArray(rule?.actions) ? rule.actions : [];
  const oauth = rules.some((rule) =>
    actions(rule).some(
      (action) => action?.type === 'oauth' && action.config?.provider === 'google',
    ),
  );
  const denyOthers = rules.some(
    (rule) =>
      actions(rule).some((action) => action?.type === 'deny') &&
      Array.isArray(rule?.expressions) &&
      rule.expressions.some(
        (expression: unknown) =>
          typeof expression === 'string' &&
          expression.includes('actions.ngrok.oauth.identity.email'),
      ),
  );
  return oauth && denyOthers;
}

/** 設定のtunnelとupstream。設定に無い、またはdomainが不正なら例外 */
function tunnelSettings(
  settings: Settings,
  config: DocviewConfig,
): { domain: string; upstream: string; trafficPolicy: unknown } {
  const { tunnel } = config;
  const file = docviewPaths(settings).config;
  if (!tunnel) {
    throw new Error(
      `Docview tunnel is not configured: ${file} の tunnel（domain・trafficPolicy）を置いてください`,
    );
  }
  if (!DOMAIN_PATTERN.test(tunnel.domain ?? '')) {
    throw new Error(`Docview tunnel config is invalid: ${file}`);
  }
  return {
    domain: tunnel.domain,
    upstream: `http://${config.host}:${config.port}`,
    trafficPolicy: tunnel.trafficPolicy,
  };
}

/** 公開の前提：設定のtunnelが揃い、Googleログインの許可リストがあること。揃っていなければ例外 */
function requirePublishable(settings: Settings) {
  const target = tunnelSettings(settings, loadDocviewConfig(settings));
  if (!hasGoogleAllowList(target.trafficPolicy)) {
    throw new Error('docview tunnel requires a Google OAuth allow-list Traffic Policy');
  }
  return target;
}

/** launchdのtunnel job。公開を頼まれたときに作り、公開を止めると消す（なので、Macを再起動しても、公開中のときだけ戻る） */
export function tunnelJobSpec(settings: Settings): JobSpec {
  return {
    command: ['serve-tunnel'],
    keepAlive: true,
    throttle: 5,
    log: `${docviewPaths(settings).root}/launchd-tunnel.log`,
  };
}

/** tunnelを起こす（動いていれば使い回す。冪等）。launchdのjobに載せるので、落ちても、再起動しても戻る。公開URLのoriginも返す */
export async function publishDocview(
  { settings }: { settings: Settings },
  ngrok: Ngrok = createNgrok(),
): Promise<{ action: 'start' | 'reuse'; tunnel: TunnelState; url: string }> {
  const paths = docviewPaths(settings);
  const { domain, upstream } = requirePublishable(settings);
  const launchd = createLaunchd();
  const before = readJsonFile<TunnelState>(paths.tunnelRecord, 'tunnel state');
  const wasRunning =
    before !== null &&
    before.domain === domain &&
    before.upstream === upstream &&
    isNgrokRunning(before, ngrok) &&
    launchd.info('tunnel').loaded;
  const changed = launchd.write('tunnel', tunnelJobSpec(settings));
  const loaded = launchd.info('tunnel').loaded;
  if (loaded && (changed || !wasRunning)) await launchd.unload('tunnel');
  if (!launchd.info('tunnel').loaded) await launchd.load('tunnel');
  const tunnel = await waitForPublished({ domain, upstream, recordFile: paths.tunnelRecord, launchdLog: tunnelJobSpec(settings).log }, ngrok);
  return { action: wasRunning && !changed ? 'reuse' : 'start', tunnel, url: `https://${tunnel.domain}` };
}

/** launchdのjobが起こしたngrokのendpointが上がるまで待つ */
async function waitForPublished(
  {
    domain,
    upstream,
    recordFile,
    launchdLog,
  }: { domain: string; upstream: string; recordFile: string; launchdLog: string },
  ngrok: Ngrok,
): Promise<TunnelState> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const tunnel = readJsonFile<TunnelState>(recordFile, 'tunnel state');
    if (tunnel && tunnel.domain === domain && tunnel.upstream === upstream && isNgrokRunning(tunnel, ngrok)) {
      const endpoints = await ngrok.endpoints();
      if (endpoints.some((endpoint) => endpoint.domain === domain && endpoint.nonce === tunnel.nonce)) {
        return tunnel;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`docview tunnel did not come online: ${domain} (log: ${launchdLog})`);
}

/** launchdのtunnel job（`docview serve-tunnel`）。ngrokを手前の子processで動かし、落ちたらerrorで終わる（launchdが起こし直す） */
export async function serveDocviewTunnel({ settings }: { settings: Settings }): Promise<void> {
  const paths = docviewPaths(settings);
  const { domain, upstream, trafficPolicy } = requirePublishable(settings);
  let exited: Promise<void> = Promise.resolve();
  let child: ChildProcess | undefined;
  const ngrok = createNgrok({
    spawnProcess: (file, args, logFile) => {
      const output = openSync(logFile, 'a', 0o600);
      const spawned = spawn(file, args, { stdio: ['ignore', output, output] });
      closeSync(output);
      child = spawned;
      exited = new Promise<void>((resolve) => spawned.once('exit', () => resolve()));
      spawned.on('error', () => {});
      if (spawned.pid === undefined) throw new Error(`${file} could not be started`);
      return spawned.pid;
    },
  });
  let stopping = false;
  const stop = () => {
    stopping = true;
    child?.kill('SIGTERM');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const { tunnel } = await launchNgrok(
    {
      role: ROLE,
      domain,
      upstream,
      recordFile: paths.tunnelRecord,
      lockFile: paths.tunnelLock,
      logFile: paths.tunnelLog,
      trafficPolicy: { file: paths.trafficPolicy, policy: trafficPolicy },
      // 前のngrok（このjobの子でないもの）が残っていれば、止めて自分の子として起こし直す
      reuse: () => false,
    },
    ngrok,
  );
  await exited;
  const record = readJsonFile<TunnelState>(paths.tunnelRecord, 'tunnel state');
  if (record?.nonce === tunnel.nonce) rmSync(paths.tunnelRecord, { force: true });
  if (!stopping) throw new Error('ngrok exited');
}

/** tunnelを止めて記録を消す。公開していなければ何もしない。jobも消すので、再起動しても戻らない */
export async function unpublishDocview(
  { settings }: { settings: Settings },
  ngrok: Ngrok = createNgrok(),
): Promise<{ stopped: boolean; tunnel: TunnelState | null }> {
  const paths = docviewPaths(settings);
  const launchd = createLaunchd();
  const before = readJsonFile<TunnelState>(paths.tunnelRecord, 'tunnel state');
  const wasRunning = before !== null && isNgrokRunning(before, ngrok);
  await launchd.unload('tunnel');
  launchd.remove('tunnel');
  // jobの外で起こしたngrok（これまでの手での公開）が残っていれば、止める
  const rest = await stopNgrokRecord(
    { recordFile: paths.tunnelRecord, lockFile: paths.tunnelLock },
    ngrok,
  );
  return { stopped: wasRunning || rest.stopped, tunnel: rest.tunnel ?? before };
}

/** tunnel越しのビューアのURL（`hash`でHTMLを選んだ状態）。条件は`docviewExternalUrl`と同じ */
export function docviewExternalViewerUrl(settings: Settings, hash: string): string {
  return `${docviewExternalUrl(settings, '/')}${hash}`;
}

/** tunnel越しのURL。Docviewのtunnelが設定どおりに動いているときだけ組み立てる */
export function docviewExternalUrl(settings: Settings, route: string): string {
  const { domain, upstream } = tunnelSettings(settings, loadDocviewConfig(settings));
  const tunnel = readJsonFile<TunnelState>(
    docviewPaths(settings).tunnelRecord,
    'tunnel state',
  );
  if (tunnel?.domain !== domain || tunnel.upstream !== upstream) {
    throw new Error('Docview external tunnel is not running with its configured contract');
  }
  return new URL(route, `https://${domain}`).href;
}
