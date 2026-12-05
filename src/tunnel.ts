// Docviewの外部公開。ngrokのtunnelの設定は設定（`~/.config/docview/config.json`）の`tunnel`（domainとTraffic Policy）、
// upstreamはDocviewの`host`・`port`から作る。公開にはGoogle OAuthのallow-listを要り、無ければtunnelを起こさない。

import {
  createNgrok,
  launchNgrok,
  type Ngrok,
  readJsonFile,
  stopNgrokRecord,
  type TunnelState,
} from './platform.ts';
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

/** tunnelを起こす（動いていれば使い回す。冪等）。公開URLのoriginも返す */
export async function publishDocview(
  { settings }: { settings: Settings },
  ngrok: Ngrok = createNgrok(),
): Promise<{ action: 'start' | 'reuse'; tunnel: TunnelState; url: string }> {
  const paths = docviewPaths(settings);
  const { domain, upstream, trafficPolicy } = tunnelSettings(
    settings,
    loadDocviewConfig(settings),
  );
  if (!hasGoogleAllowList(trafficPolicy)) {
    throw new Error('docview tunnel requires a Google OAuth allow-list Traffic Policy');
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
export async function unpublishDocview(
  { settings }: { settings: Settings },
  ngrok: Ngrok = createNgrok(),
): Promise<{ stopped: boolean; tunnel: TunnelState | null }> {
  const paths = docviewPaths(settings);
  return stopNgrokRecord({ recordFile: paths.tunnelRecord, lockFile: paths.tunnelLock }, ngrok);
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
