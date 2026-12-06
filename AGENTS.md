# docview

人間に見せる材料（共有フォルダのHTML）をlocalで配信するviewerと、そのCLI（`docview`）。どのproductからも使う汎用の道具で、特定のproductの値は持たない。値はすべて設定にある。

## 設定

`~/.config/docview/config.json`（`$XDG_CONFIG_HOME`があればその下）の1つだけ。必須のkeyが無いと、足りないkeyの名前を挙げて止まる。

| key | 必須 | 意味 |
| --- | --- | --- |
| `engineeringRoot` | 必須 | HTMLの置き場の根（絶対path。symlinkでない実directory） |
| `namespaces` | 必須 | 識別子の種類の配列。`prefix`（例：`ABC-`。`<prefix><番号>`が識別子）・`directory`（根の中の置き場。`Archive/Issues`のように2階層まで入れ子にできる）・`kind`（`issue`か`project`） |
| `linearTeam` | | issueのタイトルをLinearから引くときのteam key。無ければ番号だけで動く |
| `port` | | 既定41783 |
| `stateDir` | | runtimeとprocessの記録。既定`~/.local/state/docview` |
| `dataRoots` | | `/data/<置き場>/…`で配る置き場の入口。名前 → 絶対path |
| `secretRun` | | Linearのkeyを環境に入れてcommandを動かす実行file（`<secretRun> -- <command>`の形）。無ければ`LINEAR_API_KEY`だけを使う |
| `tunnel` | | 外部公開（ngrok）。`domain`と`trafficPolicy`（Googleログインの許可リストが要る） |

```json
{
  "engineeringRoot": "/path/to/shared/Engineering",
  "namespaces": [
    { "prefix": "ABC-", "directory": "Issues", "kind": "issue" },
    { "prefix": "P-ABC-", "directory": "Projects", "kind": "project" }
  ],
  "linearTeam": "ABC",
  "dataRoots": { "media": "/path/to/media", "audio": "/path/to/audio" },
  "secretRun": "/path/to/run-with-secrets",
  "tunnel": { "domain": "viewer.example.com", "trafficPolicy": { "on_http_request": [] } }
}
```

## 資料

新しい資料は`docview new`で`<engineeringRoot>/Reports/<id>/`に作る（`namespaces`には書かない、docview自身の置き場。名前を変える前の根にある旧`Docs/`も読み、`Reports/`が無い間は`Docs/`に作る）。一覧は`index.html`の`<title>`と`docview:ref`・箱の中の最新の更新時刻を毎回読み、serverに状態を持たせない。未読はbrowserだけが覚える。

## 開発

- 検査は`npm install`の後に`npm run typecheck`と`npm test`（`test/`は、資料を作る・一覧に載る・URLを返す・画面の探す/未読という、ユーザーから見た動きだけを守る）。
- 配るのは`v*`のtagで、GitHub ActionsがReleaseを作る（`docview_<版>.tar.gz`）。使う側は`mise.toml`の`"github:taknya/docview"`で版を固定する。
- 常駐はlaunchd（`src/launchd.ts`・`src/supervision.ts`）。`docview service install`でserver・checkを`~/Library/LaunchAgents/`に登録する。tunnelのjobは`docview publish`で作り、`unpublish`で消す（公開中のときだけ再起動後に戻る）。launchdの操作は`launchctl bootstrap`/`bootout`/`kickstart`/`print`だけを使う。
- `src/runtime-server.ts`・`path-policy.ts`・`index-scan.ts`・`scan-service.ts`・`scan-worker.ts`・`issue-titles.ts`は、常駐serverとして単独で動くので、node標準module以外をimportしない（`service.ts`の`RUNTIME_FILES`）。
