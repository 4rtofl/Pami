# Pami

4rtofl で使っている GitHub・Discord・Cloudflare・AWS・エックスサーバーの権限を、このリポジトリで管理します。

> 現在は構築中です。メールのアドレスの反映と、承認の判定が動いています。承認は、必須にしています。

## 基本の考え方

このリポジトリでは、リソースの操作を、誰の承認が要るかで、4つのレベルに分けます。メール、GitHub、Discord、Cloudflare、AWS のどのリソースにも、同じレベルを使います。新しいリソースの操作を足すときは、必ずレベルを決めます。

| レベル | 必要な承認 | 当てはまる操作 | 例 |
|---|---|---|---|
| 0 | なし。申請者がそのままマージできます | 申請者だけに関わる操作 | 自分の受信箱のパスワードの変更 |
| 1 | そのリソースを使っているメンバー本人。複数いれば、申請者以外の全員 | ほかのメンバーが使うリソースを変える操作。全員で使う共有のリソースは除きます | ほかのメンバーに届くエイリアスの変更 |
| 2 | 申請者以外のメンバーのうち、誰か1人 | 共有のリソースに関わる操作 | サブドメインの追加 |
| 3 | 申請者以外のメンバー全員 | メンバー全員の同意が要る操作 | admin の受信箱のパスワードの発行 |

どのレベルの操作も、Pull Request を通します。承認が要らない操作でも、誰がいつ何を変えたかを記録に残すためです。

くわしい決まりは、[承認のレベル](docs/approval.md)に書いています。

パスワードなどの認証情報は、Pull Request にもコミットにも書きません。やり取りが要るときは、PamiBot が申請者に Discord の DM を送り、申請者は、自分にだけ見える画面で入力したり、受け取ったりします。くわしい決まりは、[認証情報の受け渡し](docs/credentials.md)に書いています。

## 申請と承認

- 変更は、このリポジトリへの Pull Request で申請します。`main` は Pull Request 経由でしか変更できません。
- レベルと承認者は、変更したファイルのパス、申請者、決まったファイルの決まった欄だけで、機械的に決まります。変更の意味は解釈しません。

| 変更したファイル | 申請者 | レベル | 承認者 |
|---|---|---|---|
| メンバーごとのファイル（`mail/members/<メンバーの名前>.json` など） | そのメンバー本人 | 0 | なし |
| メンバーごとのファイル | ほかのメンバー | 1 | そのファイルのメンバー本人 |
| 共有のリソースのファイル（`mail/subdomains.json` など） | 誰でも | 2 | 申請者以外の誰か1人 |
| 全員の同意が要るリソースのファイル（`mail/admin.json`、`members.json` など） | 誰でも | 3 | 申請者以外の全員 |
| DNS のレコードの定義（`cloudflare/dns.json`） | 誰でも | 2。ドメイン全体に関わるレコードは 3 | 申請者以外の誰か1人。3 なら、申請者以外の全員 |
| 仕様書（承認のレベルの文書を除く） | 誰でも | 2 | 申請者以外の誰か1人 |
| 承認のレベルの文書、`main` の保護ルール、Worker のコード、そのほかのファイル | 誰でも | 3 | 申請者以外の全員 |

- 定義ファイルは、リソースの種類ごとのフォルダーに置きます。レベルごとのフォルダーには分けません。ファイルごとのレベルは、`levels.json` に書きます。
- メールの持ち主や届け先は、ファイルの中に書きません。どのファイルに書いたかで決まります。
- 複数のメンバーで持つことがある Cloudflare のプロジェクトは、持ち主を、ファイルの中の `owners` に書きます。誰の承認が要るかは、持ち主で決まります。Cloudflare に書き込む Worker は、定義のとおりに書き換える設定（`apply`）にしてあります（[Cloudflare の管理](docs/cloudflare.md)）。
- メンバーの一覧は `members.json` に置き、GitHub のアカウントの ID で見分けます。
- 1つの Pull Request に複数の操作を入れると、いちばん高いレベルとして扱います。レベル1の操作が入っていれば、そのメンバー本人の承認も要ります。
- 承認のあとに新しい変更を push すると、承認はやり直しになります。

> 承認は、必須にしています。チェックの結果「Pami の検査」と「Pami の承認」の両方が成功しないと、マージできません。レベル0の変更は、承認なしで「Pami の承認」が成功します。

## 仕組み

| 置き場所 | 内容 |
|---|---|
| `members.json` | メンバーの一覧 |
| `levels.json` | ファイルごとの承認のレベル |
| `mail/` | メールの定義ファイル |
| `cloudflare/` | Cloudflare の定義ファイル。Org のドメインの DNS のレコードも、ここに書きます（[Cloudflare の管理](docs/cloudflare.md)） |
| `tools/` | 定義ファイルの検査と、エックスサーバーへの反映の部品。手元で使うコマンド |
| `worker/gateway/` | 受付の Worker（`pami`）。GitHub の Webhook を受け、Pull Request を検査し、承認がそろっているかを判定します |
| `worker/mail/` | メールの反映の Worker（`pami-mail`）。`main` に入った定義をエックスサーバーに反映し、毎日照合します |
| `worker/dns/` | DNS 専用の Worker（`pami-dns`）。サブドメインのメール用の DNS のレコードと、Org のドメインの一般のレコードを直します |
| `worker/register/` | メールの登録用の Worker（`pami-mail-register`）。受信箱のパスワードの失効、設定、発行を行います |
| `worker/bot/` | PamiBot（`pami-bot`）。メンバーと、Discord で認証情報をやり取りします |
| `worker/autoconfig/` | 自動設定の Worker（`pami-autoconfig`）。Thunderbird と Outlook に、メールサーバーの設定を返します |

検査と反映は、Cloudflare Workers で行います。GitHub Actions は使いません。
外から接続を受けるのは、受付の Worker、PamiBot、自動設定の Worker です。各サービスを操作する鍵は、外から届かない Worker に、1種類ずつ分けて持たせています。詳しくは [メールの仕様](docs/email.md) の「検査と反映の仕組み」にあります。

定義ファイルを変えたら、Pull Request を出す前に、手元で検査できます。Node.js（20 以上）だけで動きます。

```
node tools/format.mjs   # 決まった整形に直す
node tools/check.mjs    # 定義ファイルを検査する
node --test             # テストを走らせる
node tools/cloudflare-plan.mjs # Cloudflare の今の状態と定義を比べる（読み取りのトークンが要る）
```

Worker は、`main` に変更が入ると、Cloudflare の Workers Builds が自動でデプロイします。自動設定の Worker（`pami-autoconfig`）を除く9つの Worker を、それぞれこのリポジトリの `main` につないであります。自動設定の Worker は、まだつないでいないので、手元からデプロイします。ビルドが走るのは、`worker/` か `tools/` の下が変わったときだけです。`main` 以外のブランチは、ビルドしません。Pull Request のコードを、デプロイ用の鍵がある場所で動かさないためです。

このために、Cloudflare の GitHub App（Cloudflare Workers and Pages）を、このリポジトリに入れています。この App は、このリポジトリのコードと設定を書き換える権限を持ちます。

新しい Worker を足すときと、Workers Builds が使えないときは、wrangler で手元からデプロイします。ほかの Worker から呼ばれる Worker を、先にデプロイします。

```
cd worker
npm ci
npm run deploy:gateway    # 受付の Worker（pami）
npm run deploy:dns        # DNS 専用の Worker（pami-dns）
npm run deploy:mail       # メールの反映の Worker（pami-mail）
npm run deploy:register   # メールの登録用の Worker（pami-mail-register）
npm run deploy:bot        # PamiBot（pami-bot）
npm run deploy:autoconfig # 自動設定の Worker（pami-autoconfig）
npm run deploy:cf-account # Cloudflare のトークンを発行する Worker（pami-cf-account）
npm run deploy:cf-data    # D1 などを作る、消す Worker（pami-cf-data）
npm run deploy:cf-workers # Worker を作る、消す Worker（pami-cf-workers）
npm run deploy:cf         # Cloudflare の反映の進行役（pami-cf）
```

`pami` は、キュー `pami-cf` に合図を入れます。このキューも、先に作っておきます。`pami-bot` は `pami-cf-workers` を呼ぶので、`pami-cf-workers` を先にデプロイします。`pami-cf` は `pami-dns` も呼ぶので、`pami-dns` を先にデプロイします。

`pami-mail-register` は、キュー `pami-bot` に知らせを入れます。このキューは、先に作っておきます。

`pami-autoconfig` をデプロイすると、Cloudflare が、`autoconfig.4rtofl.org` と `autodiscover.4rtofl.org` の DNS のレコードと証明書を作ります。

鍵は、Worker のシークレットに置きます。GitHub には置きません。値は、コマンドを実行したあとに入力します。

```
cd worker
npx wrangler secret put GITHUB_APP_ID --config gateway/wrangler.jsonc
npx wrangler secret put XSERVER_API_KEY --config mail/wrangler.jsonc
```

| Worker | シークレット | 内容 |
|---|---|---|
| `pami` | `GITHUB_APP_ID` | GitHub App の ID |
| `pami` | `GITHUB_APP_PRIVATE_KEY` | GitHub App の秘密鍵 |
| `pami` | `GITHUB_WEBHOOK_SECRET` | Webhook の署名を確かめる鍵 |
| `pami-mail` | `XSERVER_API_KEY` | エックスサーバーの API キー |
| `pami-mail` | `XSERVER_SERVER_NAME` | エックスサーバーのサーバー名 |
| `pami-mail` | `MAIL_ADDRESS_NAMES` | 用途の名前から実際のアドレス名への対応表（JSON）。なくてもかまいません |
| `pami-dns` | `CLOUDFLARE_API_TOKEN` | 4rtofl.org と gasho.app の DNS の編集（DNS Write）と、ゾーンの読み取り（Zone Read）だけができる、Cloudflare の API トークン |
| `pami-dns` | `CLOUDFLARE_ZONE_ID` | 4rtofl.org のゾーンの ID。メール用のレコードに使います |
| `pami-mail-register` | `XSERVER_API_KEY` | エックスサーバーの API キー。`pami-mail` と同じキーを入れます |
| `pami-mail-register` | `XSERVER_SERVER_NAME` | エックスサーバーのサーバー名 |
| `pami-bot` | `DISCORD_PUBLIC_KEY` | Discord に登録した PamiBot の公開鍵。届いた通知の署名を確かめます |
| `pami-bot` | `DISCORD_APPLICATION_ID` | Discord に登録した PamiBot の ID |
| `pami-bot` | `DISCORD_BOT_TOKEN` | PamiBot の鍵。DM の送信と、コマンドの登録に使います |
| `pami-bot` | `MEMBER_DISCORD_IDS` | GitHub のアカウントの ID から Discord のユーザー ID への対応表（JSON） |
| `pami-bot` | `MAIL_SERVER_NAME` | メールアプリに設定する、エックスサーバーのホスト名。`pami-autoconfig` と同じ値を入れます。なくてもかまいません |
| `pami-autoconfig` | `MAIL_SERVER_NAME` | メールアプリに設定する、エックスサーバーのホスト名 |
| `pami-cf`、`pami-cf-data`、`pami-cf-workers`、`pami-cf-account` | `CLOUDFLARE_API_TOKEN` | Cloudflare の API トークン。権限は、Worker ごとに違います（[Cloudflare の管理](docs/cloudflare.md)の「仕組み」） |
| `pami-cf`、`pami-cf-data`、`pami-cf-workers`、`pami-cf-account` | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare のアカウントの ID |
| `pami-cf-workers` | `CLOUDFLARE_BUILDS_TOKEN` | Workers Builds の設定を書く、管理者のトークン |
| `pami-autoconfig` のほかのすべて | `KEY_TO_…`、`KEY_FROM_…`、`KEY_SELF` | Worker どうしの呼び出しで、呼び出し元を確かめる鍵。名前と、同じ値を入れる組は、[Cloudflare の管理](docs/cloudflare.md)の「呼び出し元の確認」にあります。ないと、デプロイが失敗します |

## このリポジトリは公開されています

次のものはコミットしないでください。

- メールアドレスなどの個人情報。エイリアスの実際のアドレス名と、転送先のアドレスを含みます
- Discord のユーザー ID、サーバーの ID
- AWS や Cloudflare のアカウント ID とゾーンの ID、エックスサーバーのサーバー ID
- API トークン、鍵、パスワード

これらは Worker のシークレットに置きます。
コミットに使うメールアドレスも、GitHub の noreply アドレスにしてください。

Pull Request の説明、Issue、チェックの結果も公開されます。上のものは、そこにも書かないでください。

## ブランチ保護

`main` の保護ルールは、2つ置いています。GitHub に読み込んであるのは、1つ目です。

- [.github/rulesets/protect-main-levels.json](.github/rulesets/protect-main-levels.json): チェックの結果「Pami の検査」と「Pami の承認」が成功していることを、マージの条件にします。条件にするチェックは、PamiApp が付けたものに限ります。受付の Worker の設定（`APPROVAL_MODE`）は `enforce` で、承認が足りないと「Pami の承認」が失敗になり、マージできません。
- [.github/rulesets/protect-main.json](.github/rulesets/protect-main.json): すべての Pull Request に1人の承認を求めます。受付の Worker が止まったときに、1つ目の代わりに使います。

Settings → Rules → Rulesets → New ruleset → Import a ruleset で読み込めます。

## 仕様

- [承認のレベル](docs/approval.md)
- [認証情報の受け渡し](docs/credentials.md)
- [4rtofl.org のメール運用](docs/email.md)
- [Cloudflare の管理](docs/cloudflare.md)
