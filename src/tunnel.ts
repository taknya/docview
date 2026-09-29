// Illustrateの外部公開。ngrokのtunnelは、`@sapilio/dev`のtunnel（machine service）のrole `illustrate`である。
// 公開にはGoogle OAuthのallow-listを要り、無ければtunnelを起こさない。

import {
  createNgrok,
  loadTunnelConfig,
  type LocalState,
  type Ngrok,
  readTunnel,
  startTunnel,
  stopTunnel,
  type TunnelState,
} from '@sapilio/dev';

/** tunnelを起こす（動いていれば使い回す。冪等）。公開URLのoriginも返す */
export async function publishIllustrate(
  { localState }: { localState: LocalState },
  ngrok: Ngrok = createNgrok(),
): Promise<{ action: 'start' | 'reuse'; tunnel: TunnelState; url: string }> {
  const { action, tunnel } = await startTunnel({ localState, role: 'illustrate' }, ngrok);
  return { action, tunnel, url: `https://${tunnel.domain}` };
}

/** tunnelを止めて記録を消す。公開していなければ何もしない */
export async function unpublishIllustrate(
  { localState }: { localState: LocalState },
  ngrok: Ngrok = createNgrok(),
): Promise<{ stopped: boolean; tunnel: TunnelState | null }> {
  return stopTunnel({ localState, role: 'illustrate', maintenance: true }, ngrok);
}

/** tunnel越しのURL。Illustrateのtunnelが設定どおりに動いているときだけ組み立てる */
export function illustrateExternalUrl(localState: LocalState, route: string): string {
  const tunnelConfig = loadTunnelConfig(localState);
  const tunnel = readTunnel(localState, 'illustrate');
  const domain = tunnelConfig.domains.illustrate;
  if (tunnel?.domain !== domain || tunnel.upstream !== tunnelConfig.illustrate.upstream) {
    throw new Error('Illustrate external tunnel is not running with its configured contract');
  }
  return new URL(route, `https://${domain}`).href;
}
