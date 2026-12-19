# docview

共有フォルダのHTMLをlocalで配信するviewerと、そのCLI（`docview`）。Macに1つ入れ、どのrepoからでも呼ぶ。

## 入れ方

mise の global に、node（22.18以上。ここでは24）と docview を入れる。

```sh
mise use -g node@24
mise use -g github:taknya/docview@0.5.0
```

どのdirectoryでも `docview status` が動けばよい。続けて、設定を置き、`docview install --confirm` のあと `docview service install` で常駐させる。

## 常駐させる（launchd）

```sh
docview service install     # launchdに登録して、serverを起こす（やり直しても同じ）
docview service status      # 登録と応答を見る
docview service uninstall   # 登録を外す（公開中ならtunnelも止める）
```

`~/Library/LaunchAgents/` に3つ登録する。logは状態の置き場（`stateDir`）の `launchd-*.log`。

| label | 役目 |
| --- | --- |
| `io.github.taknya.docview` | serverを手前で動かす（`docview serve`）。落ちたらlaunchdがすぐ（1秒で）起こし直す |
| `io.github.taknya.docview.check` | 60秒ごとに応答を見て、固まっていたら起こし直す |
| `io.github.taknya.docview.tunnel` | 外部公開のとき（`docview publish`）だけ登録する。`docview unpublish` で消す |

- 外部公開は頼まれたときだけ。止まっていても勝手には公開し直さない。Macを再起動すると、公開中だったときだけtunnelが戻る。
- `docview ensure-running` と `docview upgrade-maintenance` と `docview stop-maintenance` は、登録していればlaunchctlで動く（呼び方は同じ）。`stop-maintenance` で止めたserverは、`ensure-running` で起こすまで、checkも起こさない。
- 版を上げる（Releaseを切った後）は、次の1行。入れ替えと再起動まで済む（`mise.toml`の版は`latest`にしておく）。
  ```sh
  mise install --minimum-release-age 0s github:taknya/docview@latest && docview install --confirm && docview upgrade-maintenance --confirm
  ```
  - `--minimum-release-age 0s`は、miseの「公開から24時間たつまで入れない」を、この道具だけ外す。
  - `upgrade-maintenance`は、新しいruntimeを動作確認してから常駐serverを切り替え、plistのpath（版・node）も更新する。plistに新しい設定（例：`MaterializeDatalessFiles`）が増えた版のときは、続けて`docview service install`を打つ（`upgrade-maintenance`はplistの中身が同じ版では書き換えない）。
  - plistのnodeは、打ったshellの`node`になる。mise以外のnode（fnmなど）が先にPATHにあるなら、`PATH=$HOME/.local/share/mise/installs/node/24.11.0/bin:$PATH`を前に付けて打つ。

## 資料を作る・開く

資料は1つが1つの箱 `<engineeringRoot>/Reports/<id>/`（旧の名前`Docs/`も読む。IDは6文字のランダム。0–9とa–zからi・l・o・uを除いた32字）。

```sh
docview new --title "題" --page <名前> [--ref item:518]... [--json]   # 箱と<名前>.htmlの雛形を作り、id・dir・file・urlを返す
docview resolve <id>                                    # 資料のURL（viewerUrl）を返す（index.htmlが無い箱は、直下で更新が最新の1本）
```

- `--page`は必須（省略するとエラー）。題から名前は作らない。意味のある名前（例：`2-no-index`）を付ける。`index.html`は作らない（`--page index`と付けたときだけ作れる。以前の`docview new`が`--page`なしで`index.html`を作る動きは、なくなった）。直しは同じページを上書きする。版を分けるときは`<同じ名前>-v2.html`を足し、別の中身は別の名前にする（下の「版」）。
- 題は各ページの`<title>`、関係する仕事は`<meta name="docview:ref" content="item:518">`（いくつでも）。一覧はこれを毎回読む。箱に`index.html`があれば、そのものが箱の全資料に付く（これまでどおり）。無ければ、各ページ自身の`docview:ref`がそのページに付く。別の設定fileも、serverの状態も持たない。読んだ題・refsは、更新時刻・大きさと一緒に`<stateDir>/head-cache.json`に残し、再起動後も同じファイルは読み直さない（変わったものだけ読み直す。壊れていれば捨てて空から始める）。読む順は資料の箱が先で、新しい更新から。
- 箱は「無いときだけ作る」で作り、既にあればIDを作り直す。同時に作っても重ならず、serverが止まっていても作れる。
- 画面は `http://localhost:41783/#<id>` で全幅に開く。`⌘K`（または`/`）で探す窓が開く（新しい順。題・ID・関係で絞る。↑↓で選びEnter、Escで閉じる）。未読は、browserが「IDごとに最後に見た更新時刻」を覚えて数える。開いている資料が直ると、その場で読み直す。
- **箱の直下＝見せる資料、サブフォルダ＝部品。** 箱の直下の`.html`と`.md`が、資料ごとに一覧の1行になる（更新時刻の新しい順。箱では束ねず、版は下のとおりまとめる）。サブフォルダの中は一覧に出さない（資料の中のリンクからは今どおり開ける）。
- 1行は、1行目に資料の題（HTMLは`<title>`、`.md`は最初の`#`見出し。無ければファイル名）、2行目にID・（`.md`の印）・更新時刻（箱の題は出さない。探す入力では箱の題にも当たる）。資料のURLは`#<id>`と`#<id>/<ファイル名>`。`#<id>`（ページ名なし）は、`index.html`があればそれ、無ければ箱の直下の`.html`・`.md`のうち更新時刻が最新の1本を開く。未読は資料ごと。`.md`はserverがHTMLに変換して出す（変換は`marked`を`src/marked.js`に取り込んだもの）。
- **版**：同じ箱の直下で拡張子が同じ資料のうち、名前から末尾の版番号（`-v2`。重なった`-v7-v2`も）と頭の番号（`7-`など）を取ると同じになるものは、1つの資料の版（取ると名前が空になるときは取らない）。最新の版は番号が最大のもの（番号なし＝v1。v7 < v7-v2 < v8。更新時刻では決めない。番号が同じなら更新が新しいほう）。⌘Kの一覧と「同じ箱の資料」には最新の版だけを出す。前の版のURLはそのまま開け、開くと帯に「前の版 vN → 最新へ」が出る。ファイルは動かさない・書き換えない。
- 開いた資料の帯：箱の直下のファイルが2本以上のとき「同じ箱の資料 N」ボタンが出て（Nは版をまとめた資料の数）、押すと同じ箱の資料が更新の新しい順に1資料1行で並び、選ぶと開く。版が2つ以上の行の「版 N」を押すと、前の版が版の番号と日時で新しい順に出る（`⌘J`／`Ctrl+J`でも開閉。開くと今の資料の行が選ばれ、↑↓・Enter・1〜9で選べ、→←で前の版を開閉）。「i」ボタンでID（コピー）・関係の札・更新時刻を見る。一覧・これらの窓はEscで閉じる。
- 旧の`<接頭辞><番号>/`の箱は動かさず、箱ごとに1行（題はissueの題）で「旧」として並ぶ。HTMLが2本以上の箱は、開くと箱の中の一覧が出る。サブフォルダの中（部品）は一覧に出さないが、URLでは開ける。文字を打つと、箱の中のファイル名・題にも当たる。上の帯は道具だけで、題は出さない（タブの名前に出る）。`#SOL-N/ファイル名`で開ける（`docview resolve --id SOL-N --file ファイル名`）。

## 資料の作り方・渡し方

skill `visualize` から移した道具の決まり。見せ方は skill `visualize`、置き場の地図は skill `drive-layout`。

- **箱**：資料は1つが1つの箱。`docview new --title "題" --page <名前> [--ref item:N] [--ref SOL-N]` で作り、HTMLは箱の`<名前>.html`（`index.html`は置かない。既存の`index.html`のある箱はこれまでどおり）。箱の直下＝見せる資料（`.html`・`.md`。資料ごとに一覧に載り、版はまとめる）、サブフォルダ＝部品（一覧に出さない）。画像・部品は同じ箱に置く（ownerの決定 2026-12-05、item 518）。直しは同じページを上書きする。版を分けるのは「前を残して」と言われた・OKした版を後で変える・案を作り直して前と見比べて選ぶ、のときだけで、名前は`<同じ名前>-v2.html`。
- **渡す**：`docview new` が返した URL（`http://localhost:41783/#<ID>`）を `[題（ID）](URL)` で渡す。`docview resolve <ID>` でも得られる。渡す前に `docview ensure-running --confirm`。
- **リンクの形**：必ずビューア経由（`#<ID>`）で渡す。箱の中の別ページは `#<ID>/<ファイル名>`（例：`http://localhost:41783/#zc4cdg/5-diff.html`。開くことを確かめた）。`http://localhost:41783/<ID>/<ファイル>.html` の直リンクは、ビューアの帯が消えて他の資料へ移れないので渡さない。
- **リンクを開くタブ**：HTML・Markdown資料とビューアの帯では、docview と異なるオリジンへの HTTP・HTTPS リンクは新しいタブで開く（`target="_blank" rel="noopener noreferrer"`）。`#<ID>`、`#<ID>/<ファイル名>`、相対リンクなど、docview 内へのリンクは同じタブで開く。帯の「資料だけを新しいタブで開く」ボタンでは、資料を別タブに開ける。
- **外へ見せる**：人間が求めたときだけ `docview publish`。開けなければ `ensure-running --confirm` の後にもう一度 publish。domain は `sapilio-visual.ngrok.app` だけ（Google OAuth の許可リストがある）。tunnel の設定と許可リストは変えない。求められていないのに公開しない。
- **音声・動画・画像**：共有ドライブへ写さず、HTMLから `/data/pipeline/…`・`/data/shorts/…`・`/data/issues/…` で HDD の元の置き場を指す（例：`<audio src="/data/pipeline/runs/episodes/<run>/phases/narrate/audio.m4a">`）。HDD が外れている間は再生できず、上部に帯が出る。

## 設定

`~/.config/docview/config.json` の1つだけ。例（値は架空）：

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
mise use -g github:taknya/docview@新しい版
docview upgrade-maintenance --confirm
```

新しいruntimeを動作確認してから、常駐serverを切り替える。切り替えたら `http://localhost:41783/` が開くことを確かめる。

## illustrate からの移行（0.3.0）

0.2.0までの名前は `illustrate`。0.3.0で `docview` に変わった。設定の場所・状態の置き場・serviceIdも変わるので、次の順で切り替える。

1. 旧版の常駐serverを止める：`illustrate stop-maintenance --confirm`（tunnelを使っていれば先に `illustrate unpublish`）。
2. `~/.config/illustrate/` を `~/.config/docview/` へ移す。`stateDir` を設定に書いていれば、その場所はそのまま使える（置き場の名前は変わらない）。
3. mise の global を `github:taknya/docview` に替え、`github:taknya/illustrate` を消す。
4. `docview install --confirm`、`docview upgrade-maintenance --confirm`、`docview ensure-running --confirm`（installだけでは旧runtimeが有効のまま。旧版のprocess記録が残っていれば消す）。tunnelを使っていれば `docview publish`。

