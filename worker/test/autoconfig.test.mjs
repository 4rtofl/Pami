import assert from "node:assert/strict";
import { test } from "node:test";
import { CONFIG_PATH, configXml, createAutoconfig } from "../src/autoconfig.mjs";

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
  for (const path of ["/", "/mail/config-v1.1.xml/", "/autodiscover/autodiscover.xml", "/.well-known/autoconfig/mail/config-v1.1.xml"]) {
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
