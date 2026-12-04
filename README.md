# hermes-ai-statusline

Hermes Agent（Nous Research）のデスクトップアプリの一番下のバーに、Claude CodeとCodexの使用量の残りと、いま操作している会話の情報を出すプラグイン。

```
↻  Ctx 25%  ⎇ main  local-ffcaea7c…  Claude 5h 70% (1h58m) · 1w 77% (5d15h) · <アカウント名>  Codex 5h 71% (2h13m) · …
```

項目は↻・Ctx・ブランチ・セッションID・Claude・Codexの6つで、初めはこの順に左から並ぶ。ブランチが取れないときと、セッションIDを出さない設定のときは、その項目はバーに出ない（並び順には残る）。

- Claude・Codexの%は残りの量、Ctxの%は使ったコンテキストの割合。Claude・Codexにマウスを乗せると、使用した%・リセットの日時・メールとプラン・取得した時刻が出る。6つの項目と、バックエンドに届かないときに出る「ai-statusline ?」の吹き出しは、どれもカーソルを吹き出しの上へ移しても閉じず、文字を選んで⌘Cでコピーできる。吹き出しの中で⌘Aを押すと、その吹き出しの文字だけを選ぶ。期間の表は、1つの期間が1行になる形でコピーされる。
- Claude・Codexをクリックすると、Orcaに登録されたアカウントの一覧が出る。選ぶと、Orcaの切り替え（ローカルのソケットで`accounts.selectClaude`・`accounts.selectCodex`）で切り替わる。Orcaの画面・Orcaのターミナル・Hermesの次のClaudeのターンが、そのアカウントに移る。Orcaが閉じていると一覧は出ない。
- ↻で、Claude・Codexの残りとアカウント名、アカウントの一覧、ブランチ、コンテキストをまとめて取り直す。セッションIDをクリックするとコピーする。セッションIDを出さない設定では、Ctxをクリックするとコピーする。
- Orcaの画面で切り替えたときも、バーは`~/.claude/.credentials.json`の更新を見て、15秒以内に新しいアカウントの名前と残りに変わる。
- Codexの数字は`~/.codex`のログイン（Orcaの「システムの既定」）から取る。Orcaに別のCodexのアカウントを足して選んでも、数字は`~/.codex`のまま。
- Ctx・ブランチ・セッションIDは、いま操作している会話（タイルを含む）に合わせて変わる。
- 並び順は、バーの上で項目をドラッグするか、設定 → プラグイン →「AI Statusline」の「並び順」で行をドラッグするか↑↓を押して入れ替える。すぐバーに反映され、再起動しても残る。アプリの項目（ワークスペースなど）より前には出せない。
- 色は、設定 → プラグイン →「AI Statusline」で項目ごとに選べる。警告の色（残り30%以下・Ctx 70%以上は黄、残り10%以下・Ctx 90%以上は赤）は固定。

## 構成

Hermesの「agentとdesktopの両方を持つプラグイン（unified package）」の形。

| パス | 役割 |
|---|---|
| `plugin.yaml`・`__init__.py` | agent。フック・ツールは無く、バックエンドを載せるためだけにある |
| `dashboard/plugin_api.py` | Gatewayに載るバックエンドの入口。`/api/plugins/ai-statusline/<name>`を`statusline_core.py`に振り分けるだけ |
| `dashboard/statusline_core.py` | 値の取り方。Claudeの枠はHermes本体の`fetch_account_usage`（Claude Codeの`get_usage`）、Codexの枠とログインは`codex app-server`の`account/rateLimits/read`・`account/read`、Claudeのログインは`claude auth status`、ブランチは`git branch --show-current` |
| `desktop/plugin.js` | デスクトップアプリの表示と設定ページ |

## 入れ方

```bash
git clone git@github.com:moyashimegane/hermes-ai-statusline.git ~/projects/hermes-ai-statusline
ln -s ~/projects/hermes-ai-statusline ~/.hermes/plugins/ai-statusline
hermes plugins enable ai-statusline   # config.yamlのplugins.enabledに入る。Gatewayの再起動が要る
```

デスクトップアプリが`desktop/`を`~/.hermes/desktop-plugins/ai-statusline/`へ写す。この形のプラグインは初めは止まっているので、設定 → プラグインで「AI Statusline」をオンにする。

## 直すとき

- `desktop/plugin.js`はこのリポジトリの方を直す。保存すると、アプリが写しを作り直して読み込み直す。`~/.hermes/desktop-plugins/`の写しは直さない（次に写すとき上書きされる）。
- 1回の保存で、動くファイルにする。途中の状態で保存すると、その間に読み込まれてエラーになり、エラーの印がバーに残る。
- `dashboard/statusline_core.py`は、保存すれば次の問い合わせから使われる。
- `dashboard/plugin_api.py`を直したときは、Gatewayの再起動が要る。
