# permission

4rtofl で使っている GitHub・Discord・Cloudflare・AWS・エックスサーバーの権限を、このリポジトリで管理します。

> 現在は設計中です。各サービスへの反映はまだ行っていません。

## 基本の考え方

このリポジトリでは、リソースの操作を、承認が要るものと要らないものに分けます。メール、GitHub、Discord、Cloudflare、AWS のどのリソースにも、同じ分け方を使います。

- **承認が要らない操作**: 申請者だけに関わる操作です。申請者がそのままマージできます。
- **承認が要る操作**: ほかのメンバーや、共有のリソースに関わる操作です。申請者以外のメンバー1人が承認すると、マージできます。

どちらの操作も、Pull Request を通します。承認が要らない操作でも、誰がいつ何を変えたかを記録に残すためです。

くわしい決まりは、[承認の区分](docs/approval.md)に書いています。

パスワードなどの認証情報は、Pull Request にもコミットにも書きません。入力が要るときは、PermissionBot が申請者に Discord の DM を送り、その中で入力します。くわしい決まりは、[認証情報の入力](docs/credentials.md)に書いています。

## 申請と承認

- 変更は、このリポジトリへの Pull Request で申請します。`main` は Pull Request 経由でしか変更できません。
- 必要な承認は、変更したファイルの置き場所で決まります。

| 変更したファイル | 申請者 | 必要な承認 |
|---|---|---|
| `members/<GitHub のユーザー名>/` の下 | そのメンバー本人 | なし |
| `members/<GitHub のユーザー名>/` の下 | ほかのメンバー | そのメンバー本人 |
| それ以外のすべて | 誰でも | 申請者以外のメンバー1人 |

- 置き場所の違う変更を1つの Pull Request に混ぜると、いちばん厳しい条件で扱います。
- 承認のあとに新しい変更を push すると、承認はやり直しになります。

> 現在は設計中なので、承認を必須にしていません。どの Pull Request も、申請者がそのままマージできます。設計が終わり、承認を判定する仕組みができたら、上の決まりを有効にします。

## このリポジトリは公開されています

次のものはコミットしないでください。

- メールアドレスなどの個人情報
- AWS や Cloudflare のアカウント ID、エックスサーバーのサーバー ID
- API トークン、鍵、パスワード

これらは GitHub Actions の Environment のシークレットに置きます。
コミットに使うメールアドレスも、GitHub の noreply アドレスにしてください。

## ブランチ保護

`main` の保護ルールは [.github/rulesets/protect-main.json](.github/rulesets/protect-main.json) に置いています。
設計中の間は、このルールを GitHub に読み込みません。
Settings → Rules → Rulesets → New ruleset → Import a ruleset で読み込めます。

## 仕様

- [承認の区分](docs/approval.md)
- [認証情報の入力](docs/credentials.md)
- [4rtofl.org のメール運用](docs/email.md)
