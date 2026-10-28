// Illustrateの外部公開。ngrokのtunnelの設定は`config/services/illustrate.json`の`tunnel`（domainとTraffic Policy）、
// upstreamはIllustrateの`host`・`port`から作る。公開にはGoogle OAuthのallow-listを要り、無ければtunnelを起こさない。

import {
  createNgrok,
  launchNgrok,
  type LocalState,
  type Ngrok,
  readJsonFile,
  stopNgrokRecord,
  type TunnelState,
} from '@sapilio/dev';

import { type IllustrateConfig, illustratePaths, loadIllustrateConfig } from './service.ts';

const ROLE = 'illustrate';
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
  localState: LocalState,
  config: IllustrateConfig,
): { domain: string; upstream: string; trafficPolicy: unknown } {
  const { tunnel } = config;
  const file = illustratePaths(localState).config;
  if (!tunnel) {
    throw new Error(
      `Illustrate tunnel is not configured: ${file} の tunnel（domain・trafficPolicy）を置いてください`,
    );
  }
  if (!DOMAIN_PATTERN.test(tunnel.domain ?? '')) {
    throw new Error(`Illustrate tunnel config is invalid: ${file}`);
  }
  return {
    domain: tunnel.domain,
    upstream: `http://${config.host}:${config.port}`,
    trafficPolicy: tunnel.trafficPolicy,
  };
}

/** tunnelを起こす（動いていれば使い回す。冪等）。公開URLのoriginも返す */
export async function publishIllustrate(
  { localState }: { localState: LocalState },
  ngrok: Ngrok = createNgrok(),
): Promise<{ action: 'start' | 'reuse'; tunnel: TunnelState; url: string }> {
  const paths = illustratePaths(localState);
  const { domain, upstream, trafficPolicy } = tunnelSettings(
    localState,
    loadIllustrateConfig(localState),
  );
  if (!hasGoogleAllowList(trafficPolicy)) {
    throw new Error('illustrate tunnel requires a Google OAuth allow-list Traffic Policy');
  }
  const { action, tunnel } = await launchNgrok(
    {
      role: ROLE,
      domain,
      upstream,
      recordFile: paths.tunnelRecord,
      lockFile: paths.tunnelLock,
      logFile: paths.tunnelLog,
      trafficPolicy: { file: paths.trafficPolicy, policy: trafficPolicy },
      // 常駐serviceで、動いていれば使い回す
      reuse: () => true,
    },
    ngrok,
  );
  return { action, tunnel, url: `https://${tunnel.domain}` };
}

/** tunnelを止めて記録を消す。公開していなければ何もしない */
export async function unpublishIllustrate(
  { localState }: { localState: LocalState },
  ngrok: Ngrok = createNgrok(),
): Promise<{ stopped: boolean; tunnel: TunnelState | null }> {
  const paths = illustratePaths(localState);
  return stopNgrokRecord({ recordFile: paths.tunnelRecord, lockFile: paths.tunnelLock }, ngrok);
}

/** tunnel越しのビューアのURL（`hash`でHTMLを選んだ状態）。条件は`illustrateExternalUrl`と同じ */
export function illustrateExternalViewerUrl(localState: LocalState, hash: string): string {
  return `${illustrateExternalUrl(localState, '/')}${hash}`;
}

/** tunnel越しのURL。Illustrateのtunnelが設定どおりに動いているときだけ組み立てる */
export function illustrateExternalUrl(localState: LocalState, route: string): string {
  const { domain, upstream } = tunnelSettings(localState, loadIllustrateConfig(localState));
  const tunnel = readJsonFile<TunnelState>(
    illustratePaths(localState).tunnelRecord,
    'tunnel state',
  );
  if (tunnel?.domain !== domain || tunnel.upstream !== upstream) {
    throw new Error('Illustrate external tunnel is not running with its configured contract');
  }
  return new URL(route, `https://${domain}`).href;
}
