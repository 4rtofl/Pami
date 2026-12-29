import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AUTODISCOVER_JSON_PATH,
  AUTODISCOVER_PATH,
  CONFIG_PATH,
  addressOf,
  configXml,
  createAutoconfig,
} from "../src/autoconfig.mjs";

const SERVER = "sv00000.mail.example";
const ENV = { MAIL_SERVER_NAME: SERVER };
const autoconfig = createAutoconfig();
const get = (path, { method = "GET", env = ENV } = {}) =>
  autoconfig.fetch(new Request(`https://autoconfig.example${path}`, { method }), env);

// 入れ子を見ずに、決まった要素の中身を取り出す。
const inner = (xml, tag) => xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))?.[1];
const field = (xml, tag) => inner(xml, tag)?.trim();

test("自動設定は、IMAP と SMTP の設定を返す", async () => {
  const response = await get(CONFIG_PATH);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "text/xml; charset=utf-8");
  const xml = await response.text();
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<clientConfig version="1\.1">/);
  assert.equal(field(xml, "domain"), "4rtofl.org");
  assert.match(xml, /<emailProvider id="4rtofl\.org">/);

  const incoming = inner(xml, "incomingServer");
  assert.match(xml, /<incomingServer type="imap">/);
  assert.equal(field(incoming, "hostname"), SERVER);
  assert.equal(field(incoming, "port"), "993");
  assert.equal(field(incoming, "socketType"), "SSL");
  assert.equal(field(incoming, "username"), "%EMAILADDRESS%");
  assert.equal(field(incoming, "authentication"), "password-cleartext");

  const outgoing = inner(xml, "outgoingServer");
  assert.match(xml, /<outgoingServer type="smtp">/);
  assert.equal(field(outgoing, "hostname"), SERVER);
  assert.equal(field(outgoing, "port"), "465");
  assert.equal(field(outgoing, "socketType"), "SSL");
  assert.equal(field(outgoing, "username"), "%EMAILADDRESS%");
  assert.equal(field(outgoing, "authentication"), "password-cleartext");
});

test("暗号化しない設定と、STARTTLS の設定は返さない", () => {
  const xml = configXml(SERVER);
  assert.ok(!xml.includes("plain"));
  assert.ok(!xml.includes("STARTTLS"));
  assert.equal(xml.match(/<socketType>/g).length, 2);
});

test("URL に付いたアドレスによって、内容は変わらない", async () => {
  const plain = await (await get(CONFIG_PATH)).text();
  const withAddress = await (await get(`${CONFIG_PATH}?emailaddress=alice%404rtofl.org`)).text();
  assert.equal(withAddress, plain);
  assert.ok(!withAddress.includes("alice"));
});

test("HEAD には、本文を付けない", async () => {
  const response = await get(CONFIG_PATH, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
});

test("ほかのパスは 404、ほかのメソッドは 405", async () => {
  for (const path of ["/", "/mail/config-v1.1.xml/", "/autodiscover/autodiscover.jsonx", "/.well-known/autoconfig/mail/config-v1.1.xml"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  const response = await get(CONFIG_PATH, { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "GET, HEAD");
});

test("サーバーの名前がなければ、設定を返さない", async () => {
  assert.equal((await get(CONFIG_PATH, { env: {} })).status, 503);
  assert.equal((await get(CONFIG_PATH, { env: { MAIL_SERVER_NAME: "" } })).status, 503);
});

test("ホスト名でない値は、XML に入れない", async () => {
  for (const value of ["sv00000", "a.example</hostname><hostname>evil.example", "exa mple.com", "-a.example", "a..example", "198.51.100.1"]) {
    const response = await get(CONFIG_PATH, { env: { MAIL_SERVER_NAME: value } });
    assert.equal(response.status, 503, value);
    assert.ok(!(await response.text()).includes("evil"));
  }
});

test("サーバーの名前は、前後の空白を除き、小文字にそろえる", async () => {
  const xml = await (await get(CONFIG_PATH, { env: { MAIL_SERVER_NAME: " SV00000.Mail.Example\n" } })).text();
  assert.equal(field(inner(xml, "incomingServer"), "hostname"), SERVER);
});

// Outlook が送る本文を作る。
const outlookBody = (address) => `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request>
    <EMailAddress>${address}</EMailAddress>
    <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>
  </Request>
</Autodiscover>`;
const post = (body, { path = AUTODISCOVER_PATH, env = ENV, headers = {} } = {}) =>
  autoconfig.fetch(new Request(`https://autodiscover.example${path}`, { method: "POST", body, headers }), env);
const protocols = (xml) => [...xml.matchAll(/<Protocol>([\s\S]*?)<\/Protocol>/g)].map((match) => match[1]);

test("Outlook には、IMAP と SMTP の設定を返す", async () => {
  const response = await post(outlookBody("alice@4rtofl.org"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "text/xml; charset=utf-8");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const xml = await response.text();
  assert.match(xml, /<Autodiscover xmlns="http:\/\/schemas\.microsoft\.com\/exchange\/autodiscover\/responseschema\/2006">/);
  assert.match(xml, /<Response xmlns="http:\/\/schemas\.microsoft\.com\/exchange\/autodiscover\/outlook\/responseschema\/2006a">/);
  assert.equal(field(xml, "AccountType"), "email");
  assert.equal(field(xml, "Action"), "settings");

  const [imap, smtp, ...rest] = protocols(xml);
  assert.deepEqual(rest, []);
  assert.equal(field(imap, "Type"), "IMAP");
  assert.equal(field(imap, "Server"), SERVER);
  assert.equal(field(imap, "Port"), "993");
  assert.equal(field(imap, "LoginName"), "alice@4rtofl.org");
  assert.equal(field(imap, "SSL"), "on");
  assert.equal(field(imap, "SPA"), "off");
  assert.equal(field(imap, "AuthRequired"), "on");

  assert.equal(field(smtp, "Type"), "SMTP");
  assert.equal(field(smtp, "Server"), SERVER);
  assert.equal(field(smtp, "Port"), "465");
  assert.equal(field(smtp, "LoginName"), "alice@4rtofl.org");
  assert.equal(field(smtp, "Encryption"), "SSL");
  assert.equal(field(smtp, "AuthRequired"), "on");
  assert.equal(field(smtp, "UsePOPAuth"), "off");
});

test("Outlook 向けのパスは、大文字と小文字を区別しない", async () => {
  const response = await post(outlookBody("alice@4rtofl.org"), { path: "/Autodiscover/Autodiscover.xml" });
  assert.equal(response.status, 200);
});

test("アドレスは、小文字にそろえて返す", async () => {
  const xml = await (await post(outlookBody(" Alice@4RTOFL.org "))).text();
  assert.equal(field(xml, "LoginName"), "alice@4rtofl.org");
});

test("4rtofl.org のアドレスでなければ、答えない", async () => {
  for (const address of [
    "alice@example.com",
    "alice@pami.4rtofl.org",
    "alice@4rtofl.org.example.com",
    "alice@4rtoflxorg",
    "@4rtofl.org",
    ".alice@4rtofl.org",
    "al ice@4rtofl.org",
    "a&amp;b@4rtofl.org",
    'a"b@4rtofl.org',
    "a<b>@4rtofl.org",
  ]) {
    assert.equal(addressOf(outlookBody(address)), null, address);
    assert.equal((await post(outlookBody(address))).status, 400, address);
  }
  assert.equal((await post("")).status, 400);
  assert.equal((await post("<Autodiscover/>")).status, 400);
});

test("大きな本文は、断る", async () => {
  const large = outlookBody("alice@4rtofl.org") + " ".repeat(5000);
  assert.equal((await post(large)).status, 413);
  assert.equal((await post("x", { headers: { "Content-Length": "100000" } })).status, 413);
});

test("Outlook 向けのパスは、POST だけを受ける", async () => {
  const response = await get(AUTODISCOVER_PATH);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("Allow"), "POST");
});

test("サーバーの名前がなければ、Outlook にも設定を返さない", async () => {
  assert.equal((await post(outlookBody("alice@4rtofl.org"), { env: {} })).status, 503);
});

const json = async (path, options) => {
  const response = await get(path, options);
  return { status: response.status, type: response.headers.get("Content-Type"), body: await response.json() };
};

test("autodiscover.json は、AutodiscoverV1 に、XML の入り口の URL を返す", async () => {
  for (const path of [
    `${AUTODISCOVER_JSON_PATH}/v1.0/alice@4rtofl.org?Protocol=AutodiscoverV1`,
    `${AUTODISCOVER_JSON_PATH}/v1.0/alice@4rtofl.org?Protocol=autodiscoverv1&RedirectCount=1`,
    `${AUTODISCOVER_JSON_PATH}?Email=alice%404rtofl.org&Protocol=AutodiscoverV1`,
    "/Autodiscover/Autodiscover.json/v1.0/alice@4rtofl.org?protocol=AutodiscoverV1",
  ]) {
    const answer = await json(path);
    assert.equal(answer.status, 200, path);
    assert.equal(answer.type, "application/json; charset=utf-8");
    assert.deepEqual(answer.body, {
      Protocol: "AutodiscoverV1",
      Url: "https://autodiscover.4rtofl.org/autodiscover/autodiscover.xml",
    });
  }
});

test("autodiscover.json は、ActiveSync などの、持っていない種類に 404 を返す", async () => {
  for (const protocol of ["ActiveSync", "Ews", "Imap", "REST"]) {
    const answer = await json(`${AUTODISCOVER_JSON_PATH}/v1.0/alice@4rtofl.org?Protocol=${protocol}&RedirectCount=1`);
    assert.equal(answer.status, 404, protocol);
    assert.equal(answer.body.ErrorCode, "InvalidProtocol");
    assert.ok(answer.body.ErrorMessage.includes(`'${protocol}'`));
    assert.ok(answer.body.ErrorMessage.includes("Supported values are 'AutodiscoverV1'"));
    assert.equal(answer.body.Url, undefined);
  }
  assert.equal((await json(`${AUTODISCOVER_JSON_PATH}/v1.0/alice@4rtofl.org`)).status, 404);
});

test("autodiscover.json の答えに、アドレスも、届いた値も、そのままは入れない", async () => {
  const response = await get(`${AUTODISCOVER_JSON_PATH}/v1.0/alice@4rtofl.org?Protocol=%3Cscript%3E%22x`);
  const text = await response.text();
  assert.ok(!text.includes("alice"));
  assert.ok(!text.includes("<"));
  assert.equal(JSON.parse(text).ErrorMessage, "The given protocol value 'scriptx' is invalid. Supported values are 'AutodiscoverV1'");
});

test("autodiscover.json の URL は、届いた Host の値によらない", async () => {
  const response = await autoconfig.fetch(
    new Request(`https://evil.example${AUTODISCOVER_JSON_PATH}?Protocol=AutodiscoverV1`),
    ENV,
  );
  assert.equal((await response.json()).Url, "https://autodiscover.4rtofl.org/autodiscover/autodiscover.xml");
});

test("autodiscover.json は、GET だけを受ける。サーバーの名前がなくても答える", async () => {
  assert.equal((await post("x", { path: AUTODISCOVER_JSON_PATH })).status, 405);
  assert.equal((await json(`${AUTODISCOVER_JSON_PATH}?Protocol=AutodiscoverV1`, { env: {} })).status, 200);
});
