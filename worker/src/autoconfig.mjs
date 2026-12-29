// メールアプリの自動設定を返す Worker（pami-autoconfig）の中身。
// Thunderbird は、アドレスのドメインから https://autoconfig.<ドメイン>/mail/config-v1.1.xml を読む。
// 返すのは、エックスサーバーのメールサーバーの名前とポートだけである。鍵は持たない。
//
// - 誰に対しても、同じ内容を返す。Thunderbird が URL に付けるアドレスは、読まない。ログにも書かない。
// - メールサーバーの名前は、リポジトリに書かない。シークレット MAIL_SERVER_NAME から読む。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";

export const CONFIG_PATH = "/mail/config-v1.1.xml";

// ホスト名として使える文字だけを通す。XML に、ほかの文字を入れないためである。
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// IMAP は 993 番、SMTP は 465 番を、はじめから TLS でつなぐ（socketType は SSL）。
// 認証は、TLS の中で、アドレスとパスワードを送る（password-cleartext）。docs/email.md の「セキュリティ」。
export function configXml(serverName) {
  const server = (type, port) => `    <${type}>
      <hostname>${serverName}</hostname>
      <port>${port}</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
      <authentication>password-cleartext</authentication>
    </${type.split(" ")[0]}>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${MAIL_DOMAIN}">
    <domain>${MAIL_DOMAIN}</domain>
    <displayName>${MAIL_DOMAIN}</displayName>
    <displayShortName>4rtofl</displayShortName>
${server('incomingServer type="imap"', 993)}
${server('outgoingServer type="smtp"', 465)}
  </emailProvider>
</clientConfig>
`;
}

function plain(body, status, headers = {}) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

export function createAutoconfig() {
  return {
    fetch(request, env) {
      if (new URL(request.url).pathname !== CONFIG_PATH) return plain("not found", 404);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return plain("method not allowed", 405, { Allow: "GET, HEAD" });
      }
      const serverName = String(env.MAIL_SERVER_NAME ?? "").trim().toLowerCase();
      if (!HOST_NAME.test(serverName)) return plain("not configured", 503);
      return new Response(request.method === "HEAD" ? null : configXml(serverName), {
        status: 200,
        headers: {
          "Content-Type": "text/xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
  };
}
