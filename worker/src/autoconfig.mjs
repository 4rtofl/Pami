// メールアプリの自動設定を返す Worker（pami-autoconfig）の中身。
// 返すのは、エックスサーバーのメールサーバーの名前とポートだけである。鍵は持たない。
//
// - Thunderbird は、https://autoconfig.<ドメイン>/mail/config-v1.1.xml を GET で読む。
//   誰に対しても、同じ内容を返す。Thunderbird が URL に付けるアドレスは、読まない。
// - Outlook は、https://autodiscover.<ドメイン>/autodiscover/autodiscover.xml に、アドレスを POST で送る。
//   ログインの名前として、送られたアドレスをそのまま返す。4rtofl.org のアドレスにだけ答える。
//   Microsoft の資料には、IMAP と SMTP の書き方が載っていない。形式は、ほかのメールサービスが実際に返しているものに合わせた。
// - Microsoft の自動検出のサービスは、先に autodiscover.json で、接続先を尋ねる。
//   種類が AutodiscoverV1 のときだけ、上の autodiscover.xml の URL を返す。
//   Exchange の同期（ActiveSync）などは持っていないので、ほかの種類には 404 を返す。
// - アドレスは、覚えない。ログにも書かない。
// - メールサーバーの名前は、リポジトリに書かない。シークレット MAIL_SERVER_NAME から読む。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";

export const CONFIG_PATH = "/mail/config-v1.1.xml";
export const AUTODISCOVER_PATH = "/autodiscover/autodiscover.xml";
export const AUTODISCOVER_JSON_PATH = "/autodiscover/autodiscover.json";
// Outlook が問い合わせる名前。答えの URL に使う。届いた Host の値は、使わない。
export const AUTODISCOVER_HOST = `autodiscover.${MAIL_DOMAIN}`;

// Outlook が送る本文は、数百バイトである。大きな本文は、読まずに断る。
const MAX_BODY = 4096;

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

// Outlook が送る本文から、アドレスを取り出す。4rtofl.org のアドレスでなければ、null を返す。
// 通す文字を決めてあるので、取り出した値は、そのまま XML に入れられる。
const ADDRESS = new RegExp(
  `<EMailAddress>\\s*([a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?@${MAIL_DOMAIN.replaceAll(".", "\\.")})\\s*</EMailAddress>`,
  "i",
);

export function addressOf(body) {
  return body.match(ADDRESS)?.[1].toLowerCase() ?? null;
}

// IMAP は <SSL>on</SSL>、SMTP の 465 番は <Encryption>SSL</Encryption> と書く。
export function autodiscoverXml(serverName, address) {
  const protocol = (type, port, rest) =>
    `<Protocol><Type>${type}</Type><Server>${serverName}</Server><Port>${port}</Port>` +
    `<DomainRequired>off</DomainRequired><LoginName>${address}</LoginName><SPA>off</SPA>${rest}</Protocol>`;
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">` +
    `<Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">` +
    `<Account><AccountType>email</AccountType><Action>settings</Action>` +
    protocol("IMAP", 993, "<SSL>on</SSL><AuthRequired>on</AuthRequired>") +
    protocol(
      "SMTP",
      465,
      "<Encryption>SSL</Encryption><AuthRequired>on</AuthRequired><UsePOPAuth>off</UsePOPAuth><SMTPLast>off</SMTPLast>",
    ) +
    `</Account></Response></Autodiscover>\n`
  );
}

// autodiscover.json への答え。形式は、Microsoft の入り口と、ほかのメールサーバーの実装に合わせた。
// パスに付いたアドレスは、読まない。誰にでも同じ内容を返す。
export function autodiscoverJson(protocol) {
  if (String(protocol ?? "").toLowerCase() === "autodiscoverv1") {
    return {
      status: 200,
      body: { Protocol: "AutodiscoverV1", Url: `https://${AUTODISCOVER_HOST}${AUTODISCOVER_PATH}` },
    };
  }
  const name = String(protocol ?? "").replace(/[^0-9a-z]/gi, "").slice(0, 40);
  return {
    status: 404,
    body: {
      ErrorCode: "InvalidProtocol",
      ErrorMessage: `The given protocol value '${name}' is invalid. Supported values are 'AutodiscoverV1'`,
    },
  };
}

function plain(body, status, headers = {}) {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

export function createAutoconfig() {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const path = url.pathname;
      const lower = path.toLowerCase();

      if (lower === AUTODISCOVER_JSON_PATH || lower.startsWith(`${AUTODISCOVER_JSON_PATH}/`)) {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return plain("method not allowed", 405, { Allow: "GET, HEAD" });
        }
        const answer = autodiscoverJson(url.searchParams.get("Protocol") ?? url.searchParams.get("protocol"));
        return new Response(request.method === "HEAD" ? null : JSON.stringify(answer.body), {
          status: answer.status,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      const serverName = String(env.MAIL_SERVER_NAME ?? "").trim().toLowerCase();

      // Outlook は、パスの大文字と小文字を、決まった形では送らない。
      if (lower === AUTODISCOVER_PATH) {
        if (request.method !== "POST") return plain("method not allowed", 405, { Allow: "POST" });
        if (!HOST_NAME.test(serverName)) return plain("not configured", 503);
        if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY) return plain("too large", 413);
        const body = await request.text();
        if (body.length > MAX_BODY) return plain("too large", 413);
        const address = addressOf(body);
        if (!address) return plain("bad request", 400);
        return new Response(autodiscoverXml(serverName, address), {
          status: 200,
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }

      if (path !== CONFIG_PATH) return plain("not found", 404);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return plain("method not allowed", 405, { Allow: "GET, HEAD" });
      }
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
