// tunnelのtestの足場。Engineering rootを用意して設定（`config/services/illustrate.json`）を書き、
// tunnelの有無とTraffic Policyを選んで`tunnel`を足す。

import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { type LocalState, writeJsonAtomic } from '@sapilio/dev';

import { configureIllustrate, illustratePaths } from '../service.ts';

export const TUNNEL_DOMAIN = 'vc.example.com';

export const OAUTH_POLICY = Object.freeze({
  on_http_request: [
    { actions: [{ type: 'oauth', config: { provider: 'google' } }] },
    {
      expressions: ["!( actions.ngrok.oauth.identity.email in [ 'owner@example.com' ] )"],
      actions: [{ type: 'deny' }],
    },
  ],
});

/** `base`の下にEngineering rootを作り、設定を書く。`tunnel`が`false`なら、設定にtunnelを足さない */
export function writeIllustrateConfig(
  localState: LocalState,
  base: string,
  {
    trafficPolicy = OAUTH_POLICY,
    tunnel = true,
  }: { trafficPolicy?: unknown; tunnel?: boolean } = {},
) {
  const engineeringRoot = path.join(base, 'Drive', 'Shared drives', 'Sapilio', 'Engineering');
  mkdirSync(engineeringRoot, { recursive: true });
  const config = configureIllustrate({ localState, engineeringRoot });
  if (tunnel) {
    writeJsonAtomic(illustratePaths(localState).config, {
      ...config,
      tunnel: { domain: TUNNEL_DOMAIN, trafficPolicy },
    });
  }
}
