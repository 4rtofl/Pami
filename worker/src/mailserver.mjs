// メールアプリがつなぐ、エックスサーバーのメールサーバー。
// 自動設定の Worker と PamiBot が、同じ値を使う。
//
// - 名前は、リポジトリに書かない。Worker のシークレット MAIL_SERVER_NAME から読む。
// - IMAP は 993 番、SMTP は 465 番を、はじめから TLS でつなぐ。docs/email.md の「メールアプリの設定」。

export const IMAP_PORT = 993;
export const SMTP_PORT = 465;

// ホスト名として使える文字だけを通す。XML や Discord の文面に、ほかの文字を入れないためである。
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// シークレットに置かれた、メールサーバーの名前を返す。置かれていないか、ホスト名でなければ null を返す。
export function mailServerName(env) {
  const name = String(env?.MAIL_SERVER_NAME ?? "").trim().toLowerCase();
  return HOST_NAME.test(name) ? name : null;
}
