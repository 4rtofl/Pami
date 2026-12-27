// メールの設定のうち、公開してよい値。サーバーの名前や鍵は、ここには書かない。

export const MAIL_DOMAIN = "4rtofl.org";

// 受信箱の容量（MB）。docs/email.md の「保管」。
export const INBOX_QUOTA_MB = 2000;

// エイリアスはメールを残さないので、容量は小さくする。
export const ALIAS_QUOTA_MB = 50;

// このリポジトリが作ったアカウントに付けるメモ。削除は、このメモがあるアカウントだけにする。
export const MEMO_PREFIX = "pami:";

// このリポジトリが作ったサブドメインに付けるメモ。
export const SUBDOMAIN_MEMO = `${MEMO_PREFIX}mail`;

// このリポジトリが作った DNS のレコードに付けるコメント。直すのと消すのは、このコメントがあるレコードだけにする。
export const DNS_TAG = "pami:mail";

// DNS のレコードの TTL（秒）。
export const DNS_TTL = 300;
