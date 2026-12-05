# illustrate

人間に見せる材料（共有ドライブのHTML）をlocalで配信するviewerと、そのCLI（`illustrate`）。どのproductからも使う汎用の道具で、製品repoには依存しない。

- 置き場所の設定は`~/.config/illustrate/config.json`（`engineeringRoot`・`port`・`stateDir`・`dataRoots`・`secretRun`・`tunnel`。どれも省略でき、既定は`src/settings.ts`）。
- 検査は`npm install`の後に`npm run typecheck`。
- 配るのは`v*`のtagで、GitHub ActionsがReleaseを作る（`illustrate_<版>.tar.gz`）。使う側は`mise.toml`の`"github:taknya/illustrate"`で版を固定する。
- `src/runtime-server.ts`・`path-policy.ts`・`index-scan.ts`・`scan-service.ts`・`scan-worker.ts`・`issue-titles.ts`は、常駐serverとして単独で動くので、node標準module以外をimportしない（`service.ts`の`RUNTIME_FILES`）。
