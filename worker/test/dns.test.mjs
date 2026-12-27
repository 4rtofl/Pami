import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudflareDns } from "../src/cloudflare.mjs";
import { createDns } from "../src/dns.mjs";
import { FakeCloudflare, TOKEN, ZONE_ID } from "./fake-cloudflare.mjs";

const ZONE = "4rtofl.org";
const SPF = "v=spf1 +a:sv1.example.net +mx ~all";
const KEY = `v=DKIM1; k=rsa; p=${"A".repeat(400)}`;

function setup({ keys = true, extra = [] } = {}) {
  const cloudflare = new FakeCloudflare([
    { type: "MX", name: ZONE, content: "sv1.example.net", priority: 10, comment: "手作業" },
    { type: "TXT", name: ZONE, content: `"${SPF}"`, comment: "手作業" },
    { type: "TXT", name: `default._domainkey.${ZONE}`, content: `"${KEY.slice(0, 255)}" "${KEY.slice(255)}"`, comment: "手作業" },
    { type: "TXT", name: `_dmarc.${ZONE}`, content: '"v=DMARC1; p=none"', comment: "手作業" },
    { type: "A", name: `www.${ZONE}`, content: "192.0.2.1" },
    ...extra,
  ]);
  const env = keys ? { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ZONE_ID: ZONE_ID } : {};
  const dns = createDns({
    cloudflare: (workerEnv) =>
      new CloudflareDns({ token: workerEnv.CLOUDFLARE_API_TOKEN, zoneId: workerEnv.CLOUDFLARE_ZONE_ID, fetchImpl: cloudflare.fetch }),
  });
  const before = structuredClone(cloudflare.records);
  return { cloudflare, env, dns, before };
}
const sub = (name) => ({ name, dkim: { hostname: `default._domainkey.${name}.${ZONE}`, content: `${KEY}${name}` } });
const apexDkim = { hostname: `default._domainkey.${ZONE}`, content: KEY };

test("DNS: サブドメインの MX、SPF、DKIM を作る。元のレコードは変えない", async () => {
  const { cloudflare, env, dns, before } = setup();
  const result = await dns.sync(env, { subdomains: [sub("product-a")], apexDkim, remove: false, dryRun: false });
  assert.deepEqual(result, {
    lines: ["- サブドメイン product-a の MX: 作った", "- サブドメイン product-a の SPF: 作った", "- サブドメイン product-a の DKIM: 作った"],
    notices: [],
    failed: false,
  });
  const host = `product-a.${ZONE}`;
  assert.deepEqual(cloudflare.at("MX", host).map((record) => [record.content, record.priority, record.comment, record.ttl]), [["sv1.example.net", 10, "pami:mail", 300]]);
  assert.equal(cloudflare.at("TXT", host)[0].content, `"${SPF}"`);
  assert.equal(cloudflare.at("TXT", `default._domainkey.${host}`).length, 1);
  assert.deepEqual(cloudflare.records.slice(0, before.length), before);

  // もう一度頼んでも、何も変わらない。値が分けて返ってきても、同じ値だと分かる。
  const count = cloudflare.requests.length;
  const again = await dns.sync(env, { subdomains: [sub("product-a")], apexDkim, remove: true, dryRun: false });
  assert.deepEqual(again, { lines: [], notices: [], failed: false });
  assert.ok(cloudflare.requests.slice(count).every((request) => request.startsWith("GET ")));
});

test("DNS: 計画だけのときは、書き換えない", async () => {
  const { cloudflare, env, dns, before } = setup();
  const result = await dns.sync(env, { subdomains: [sub("product-a")], dryRun: true });
  assert.deepEqual(result.lines, ["- サブドメイン product-a の MX: 作る", "- サブドメイン product-a の SPF: 作る", "- サブドメイン product-a の DKIM: 作る"]);
  assert.deepEqual(cloudflare.records, before);
});

test("DNS: 定義から消えたサブドメインのレコードは、頼まれたときだけ消す", async () => {
  const { cloudflare, env, dns, before } = setup();
  await dns.sync(env, { subdomains: [sub("product-a")], dryRun: false });
  const kept = await dns.sync(env, { subdomains: [], remove: false, dryRun: false });
  assert.equal(kept.lines.length, 3);
  assert.equal(cloudflare.records.length, before.length + 3);
  const removed = await dns.sync(env, { subdomains: [], remove: true, dryRun: false });
  assert.equal(removed.failed, false);
  assert.deepEqual(cloudflare.records, before);
});

test("DNS: 使えない頼みは、Cloudflare を呼ばずに断る", async () => {
  const { cloudflare, env, dns } = setup();
  await assert.rejects(dns.sync(env, { subdomains: [{ name: "*.evil", dkim: null }] }), /受け付けなかった/);
  await assert.rejects(dns.sync(env, { subdomains: [{ name: "a", dkim: { hostname: `default._domainkey.${ZONE}`, content: KEY } }] }), /受け付けなかった/);
  await assert.rejects(dns.sync(env, null), /受け付けなかった/);
  assert.deepEqual(cloudflare.requests, []);
});

test("DNS: 鍵がなければ、Cloudflare を呼ばない。サブドメインがあるときは、失敗として知らせる", async () => {
  const { cloudflare, env, dns } = setup({ keys: false });
  assert.equal((await dns.sync(env, { subdomains: [] })).failed, false);
  const result = await dns.sync(env, { subdomains: [sub("product-a")] });
  assert.equal(result.failed, true);
  assert.equal(result.notices.length, 1);
  assert.deepEqual(cloudflare.requests, []);
});

test("DNS: 1 つ失敗しても、残りを続ける。失敗の文面に、値を書かない", async () => {
  const { cloudflare, env, dns } = setup();
  cloudflare.broken.add(`product-a.${ZONE}`);
  const result = await dns.sync(env, { subdomains: [sub("product-a")], dryRun: false });
  assert.equal(result.failed, true);
  assert.equal(result.notices.length, 2);
  assert.ok(result.lines.includes("- サブドメイン product-a の DKIM: 作った"));
  assert.ok(!result.lines.join("\n").includes("sv1.example.net"));
  assert.ok(!result.lines.join("\n").includes("v=spf1"));
});

test("DNS: 元のドメインの DKIM がエックスサーバーの値と違えば、知らせる。直しはしない", async () => {
  const { cloudflare, env, dns, before } = setup();
  const result = await dns.sync(env, { subdomains: [], apexDkim: { ...apexDkim, content: `${KEY}x` }, dryRun: false });
  assert.equal(result.failed, false);
  assert.equal(result.notices.length, 1);
  assert.deepEqual(cloudflare.records, before);
});

test("DNS: Cloudflare が落ちているときは、誤りを返す", async () => {
  const { cloudflare, env, dns } = setup();
  cloudflare.down = true;
  await assert.rejects(dns.sync(env, { subdomains: [sub("product-a")] }), /Cloudflare の API が失敗した（レコードの一覧の取得、状態 503）/);
});
