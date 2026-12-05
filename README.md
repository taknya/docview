# illustrate

共有フォルダのHTMLをlocalで配信するviewerと、そのCLI（`illustrate`）。Macに1つ入れ、どのrepoからでも呼ぶ。

## 入れ方

mise の global に、node（22.18以上。ここでは24）と illustrate を入れる。

```sh
mise use -g node@24
mise use -g github:taknya/illustrate@0.2.0
```

どのdirectoryでも `illustrate status` が動けばよい。

## 設定

`~/.config/illustrate/config.json` の1つだけ。例（値は架空）：

```json
{
  "engineeringRoot": "/path/to/shared/Engineering",
  "namespaces": [
    { "prefix": "ABC-", "directory": "Issues", "kind": "issue" },
    { "prefix": "P-ABC-", "directory": "Projects", "kind": "project" }
  ],
  "linearTeam": "ABC",
  "dataRoots": { "media": "/path/to/media" },
  "tunnel": { "domain": "viewer.example.com", "trafficPolicy": { "on_http_request": [] } }
}
```

各keyの意味は `AGENTS.md` の「設定」を見る。

## 版の上げ方

```sh
mise use -g github:taknya/illustrate@新しい版
illustrate upgrade-maintenance --confirm
```

新しいruntimeを動作確認してから、常駐serverを切り替える。切り替えたら `http://localhost:41783/` が開くことを確かめる。
