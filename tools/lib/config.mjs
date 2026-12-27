// メールの設定のうち、公開してよい値。サーバーの名前や鍵は、ここには書かない。

export const MAIL_DOMAIN = "4rtofl.org";

// 受信箱の容量（MB）。docs/email.md の「保管」。
export const INBOX_QUOTA_MB = 2000;

// エイリアスはメールを残さないので、容量は小さくする。
export const ALIAS_QUOTA_MB = 50;

// このリポジトリが作ったアカウントに付けるメモ。削除は、このメモがあるアカウントだけにする。
export const MEMO_PREFIX = "pami:";
