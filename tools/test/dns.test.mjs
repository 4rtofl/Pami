import assert from "node:assert/strict";
import { test } from "node:test";
import { DNS_TAG } from "../lib/config.mjs";
import { checkRequest, planDns, txtValue } from "../lib/dns.mjs";

const ZONE = "example.test";
const SPF = "v=spf1 +a:sv1.example.net +mx ~all";
const KEY = `v=DKIM1; k=rsa; p=${"A".repeat(400)}`;
// Cloudflare が返す形。引用符で囲み、255 文字ごとに分ける。
const quoted = (value) => (value.match(/.{1,255}/g) ?? []).map((part) => `"${part}"`).join(" ");

// 4rtofl.org に当たるドメインの、手で作ったレコード。
function apex() {
  return [
    { id: "a1", type: "MX", name: ZONE, content: "sv1.example.net", priority: 10, comment: "手作業" },
    { id: "a2", type: "TXT", name: ZONE, content: quoted(SPF), comment: "手作業" },
    { id: "a3", type: "TXT", name: `default._domainkey.${ZONE}`, content: quoted(KEY), comment: "手作業" },
    { id: "a4", type: "TXT", name: `_dmarc.${ZONE}`, content: '"v=DMARC1; p=none"', comment: "手作業" },
    { id: "a5", type: "TXT", name: ZONE, content: '"site-verification=abc"', comment: null },
  ];
}
const dkim = (name) => ({ hostname: `default._domainkey.${name}.${ZONE}`, content: `${KEY}${name}` });
const sub = (name) => ({ name, dkim: dkim(name) });

// 計画のとおりに、レコードの一覧を書き換える。
function applyPlan(records, actions) {
  let next = [...records];
  for (const action of actions) {
    if (action.op === "create") next.push({ id: `n${next.length}`, ...action.record, content: action.record.type === "TXT" ? quoted(action.record.content) : action.record.content });
    if (action.op === "update") next = next.map((record) => (record.id === action.id ? { ...record, content: quoted(action.record.content) } : record));
    if (action.op === "delete") next = next.filter((record) => record.id !== action.id);
  }
  return next;
}
const run = (records, subdomains, options = {}) => planDns({ records, zone: ZONE, subdomains, ...options });

test("TXT の値: 引用符で分けられた値を、つなげて戻す", () => {
  assert.equal(txtValue(quoted(KEY)), KEY);
  assert.equal(txtValue("v=spf1 ~all"), "v=spf1 ~all");
  assert.equal(txtValue('"a\\"b"'), 'a"b');
});

test("新しいサブドメインには、MX、SPF、DKIM を作る。値は、元のドメインから写す", () => {
  const { actions, errors, notices } = run(apex(), [sub("product-a")]);
  assert.deepEqual(errors, []);
  assert.deepEqual(notices, []);
  assert.deepEqual(actions.map((action) => [action.op, action.label]), [
    ["create", "サブドメイン product-a の MX"],
    ["create", "サブドメイン product-a の SPF"],
    ["create", "サブドメイン product-a の DKIM"],
  ]);
  const [mx, spf, key] = actions.map((action) => action.record);
  assert.deepEqual(mx, { type: "MX", name: `product-a.${ZONE}`, content: "sv1.example.net", priority: 10, ttl: 300, comment: DNS_TAG });
  assert.equal(spf.content, SPF);
  assert.equal(key.name, `default._domainkey.product-a.${ZONE}`);
  assert.equal(key.comment, DNS_TAG);
});

test("反映したあとは、直すことがない", () => {
  const records = applyPlan(apex(), run(apex(), [sub("product-a")]).actions);
  assert.deepEqual(run(records, [sub("product-a")]).actions, []);
});

test("元のドメインのレコードは、書き換えない", () => {
  const records = applyPlan(apex(), run(apex(), [sub("product-a")]).actions);
  const changed = { ...dkim("product-a"), content: `${KEY}changed` };
  const actions = [
    ...run(records, [{ name: "product-a", dkim: changed }]).actions,
    ...run(records, [], { remove: true }).actions,
  ];
  for (const action of actions) {
    assert.ok(!["a1", "a2", "a3", "a4", "a5"].includes(action.id), "元のドメインのレコードを、直さない、消さない");
    if (action.record) assert.notEqual(action.record.name, ZONE);
  }
});

test("DKIM の値が変わったら、このリポジトリのレコードを直す", () => {
  const records = applyPlan(apex(), run(apex(), [sub("product-a")]).actions);
  const changed = { ...dkim("product-a"), content: `${KEY}changed` };
  const { actions } = run(records, [{ name: "product-a", dkim: changed }]);
  assert.deepEqual(actions.map((action) => [action.op, action.label]), [["update", "サブドメイン product-a の DKIM"]]);
});

test("手で作られたレコードは、直さない。2 つ目も作らない", () => {
  const records = [
    ...apex(),
    { id: "m1", type: "TXT", name: `product-a.${ZONE}`, content: '"v=spf1 -all"', comment: null },
    { id: "m2", type: "MX", name: `product-a.${ZONE}`, content: "other.example.net", priority: 5, comment: null },
  ];
  const { actions } = run(records, [sub("product-a")]);
  assert.deepEqual(actions.map((action) => [action.op, action.label]), [
    ["create", "サブドメイン product-a の MX"],
    ["skip", "サブドメイン product-a の MX"],
    ["skip", "サブドメイン product-a の SPF"],
    ["create", "サブドメイン product-a の DKIM"],
  ]);
});

test("定義から消えたサブドメインのレコードは、頼まれたときだけ消す。手で作られたものは消さない", () => {
  const records = [
    ...applyPlan(apex(), run(apex(), [sub("product-a")]).actions),
    { id: "m1", type: "MX", name: `shop.${ZONE}`, content: "sv1.example.net", priority: 10, comment: null },
  ];
  const kept = run(records, []).actions;
  assert.deepEqual(kept.map((action) => action.op), ["keep", "keep", "keep"]);
  const removed = run(records, [], { remove: true }).actions;
  assert.deepEqual(removed.map((action) => [action.op, action.label]), [
    ["delete", "定義から消えたサブドメイン product-a の MX"],
    ["delete", "定義から消えたサブドメイン product-a の SPF"],
    ["delete", "定義から消えたサブドメイン product-a の DKIM"],
  ]);
  assert.ok(!removed.some((action) => action.id === "m1"));
});

test("DKIM の値を読めなかったサブドメインは、今ある DKIM を残す", () => {
  const records = applyPlan(apex(), run(apex(), [sub("product-a")]).actions);
  assert.deepEqual(run(records, [{ name: "product-a", dkim: null }], { remove: true }).actions, []);
});

test("元のドメインに MX か SPF がなければ、何も作らない", () => {
  const { actions, errors } = run(apex().filter((record) => record.id !== "a1"), [sub("product-a")]);
  assert.deepEqual(actions, []);
  assert.equal(errors.length, 1);
});

test("元のドメインの DKIM がエックスサーバーの値と違うか、DMARC がなければ、知らせる", () => {
  const apexDkim = { hostname: `default._domainkey.${ZONE}`, content: KEY };
  assert.deepEqual(run(apex(), [], { apexDkim }).notices, []);
  assert.equal(run(apex(), [], { apexDkim: { ...apexDkim, content: `${KEY}x` } }).notices.length, 1);
  assert.equal(run(apex().filter((record) => record.id !== "a4"), []).notices.length, 1);
});

test("頼まれた内容の検査: 名前と DKIM の置き場所を確かめる", () => {
  const ok = { subdomains: [sub("product-a")], apexDkim: { hostname: "default._domainkey", content: KEY } };
  assert.equal(checkRequest(ok, ZONE), null);
  const bad = (subdomains) => checkRequest({ subdomains }, ZONE);
  assert.ok(bad("product-a"));
  assert.ok(bad([{ name: "Product.A", dkim: null }]));
  assert.ok(bad([{ name: "_dmarc", dkim: null }]));
  assert.ok(bad([sub("product-a"), sub("product-a")]));
  // ほかの名前に、DKIM のレコードを置かせない。
  assert.ok(bad([{ name: "product-a", dkim: { hostname: `default._domainkey.${ZONE}`, content: KEY } }]));
  assert.ok(bad([{ name: "product-a", dkim: { hostname: `www.${ZONE}`, content: KEY } }]));
  assert.ok(bad([{ name: "product-a", dkim: { ...dkim("product-a"), content: "v=spf1 +all" } }]));
  assert.ok(bad(Array.from({ length: 51 }, (_, index) => ({ name: `s${index}`, dkim: null }))));
});
