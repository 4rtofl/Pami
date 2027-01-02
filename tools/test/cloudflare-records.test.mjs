// 一般の DNS のレコード（cloudflare/dns.json）の、検査、レベルの判定、計画、照合のテスト。

import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical } from "../lib/canonical.mjs";
import { clashes, planRecords, publicName, RECORD_TAG, undefinedRecords } from "../lib/cloudflare/records.mjs";
import { isApproved, judge } from "../lib/levels.mjs";
import { checkReport } from "../lib/report.mjs";
import { loadDefinitions } from "../lib/repo.mjs";
import { ACCOUNT, cloudflareFiles, defaultFiles, LEVELS, MEMBERS } from "./helpers.mjs";

const PATH = "cloudflare/dns.json";
const ACCOUNT_PATH = "cloudflare/account.json";
const HEX = "0123456789abcdef0123456789abcdef";
const rec = (name, type = "A", content = { A: "192.0.2.1", AAAA: "2001:db8::1", CNAME: "example.net", NS: "ns1.example.net", TXT: "hello" }[type]) => ({
  content,
  name,
  purpose: "テスト",
  type,
});
const sorted = (records) => [...records].sort((a, b) => ([a.name, a.type, a.content].join("\n") < [b.name, b.type, b.content].join("\n") ? -1 : 1));
const filesOf = (dns, options = {}, more = {}) =>
  new Map(Object.entries(defaultFiles({ ...cloudflareFiles({ foo: { owners: ["alice"], workers: { foo: {} } } }, { dns, ...options }), ...more })));
const errorsOf = (...args) => loadDefinitions(filesOf(...args)).errors;
const passes = (record, ...rest) => assert.deepEqual(errorsOf([record], ...rest), [], JSON.stringify(record));
function fails(record, pattern, ...rest) {
  const errors = errorsOf([record], ...rest);
  assert.ok(errors.some((error) => pattern.test(error)), `${JSON.stringify(record)}: ${errors.join(" / ") || "誤りなし"}`);
}

// ---- 定義の検査 ----

test("dns.json: なければ、何もしない印（null）になる。空でも置ける", () => {
  assert.equal(loadDefinitions(filesOf(undefined)).model.cloudflare.dns, null);
  const { errors, model } = loadDefinitions(filesOf([]));
  assert.deepEqual(errors, []);
  assert.deepEqual(model.cloudflare.dns, { records: [] });
});

test("dns.json: 扱う種類を読める", () => {
  const records = sorted([
    rec("a.4rtofl.org"),
    rec("a.4rtofl.org", "A", "192.0.2.2"),
    rec("a.4rtofl.org", "AAAA"),
    rec("b.4rtofl.org", "CNAME", "_x1.example.net"),
    rec("c.gasho.app", "NS"),
    rec("_acme-challenge.d.gasho.app", "TXT", "x".repeat(600)),
    rec("gasho.app", "TXT", "site-verification=abc; x='1'"),
  ]);
  assert.deepEqual(errorsOf(records), []);
});

test("dns.json: 形の誤り", () => {
  const raw = (value) => loadDefinitions(filesOf([], {}, { [PATH]: value })).errors;
  for (const value of [[], {}, { records: {} }, { records: [], known: [] }, { records: [null] }, { records: [{ name: "a.4rtofl.org" }] }]) {
    assert.ok(raw(value).some((error) => error.startsWith(PATH)), JSON.stringify(value));
  }
  fails({ ...rec("a.4rtofl.org"), content: 1 }, /文字列ではない/);
  for (const proxied of [true, false]) fails({ ...rec("a.4rtofl.org"), proxied }, /プロキシあり/);
  fails({ ...rec("a.4rtofl.org"), ttl: 60 }, /項目は/);
  for (const purpose of ["", " ", " a", "a\nb", "a".repeat(201)]) fails({ ...rec("a.4rtofl.org"), purpose }, /purpose/);
  for (const type of ["a", "SRV", "CAA", "HTTPS", "DNAME", "PTR", ""]) fails(rec("a.4rtofl.org", type, "x"), /種類は/);
  const [a, b] = [rec("a.4rtofl.org"), rec("b.4rtofl.org")];
  assert.ok(errorsOf([b, a])[0].includes("順に並べ"));
  assert.ok(errorsOf([a, { ...a, purpose: "別" }])[0].includes("2回書かない"));
});

test("dns.json: 名前は、使えるドメインの中の、小文字のものだけ。「*」は断る", () => {
  for (const name of ["*.4rtofl.org", "*", "a.*.gasho.app"]) fails(rec(name), /「\*」/);
  for (const name of ["A.4rtofl.org", "a.4rtofl.org.", "a..gasho.app", "a b.gasho.app", "\\097.gasho.app", "ａ.gasho.app", "a_b.gasho.app", "-a.gasho.app", ""]) {
    fails(rec(name), /小文字/);
  }
  for (const name of ["a.example.com", "x4rtofl.org", "4rtofl.org.example.com", "org"]) fails(rec(name), /使えるドメイン|小文字/);
});

test("dns.json: 値の誤り", () => {
  for (const content of ["192.0.2.256", "192.0.2.01", "192.0.2", "10.0.0.1", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "example.net"]) {
    fails(rec("a.4rtofl.org", "A", content), /IPv4/);
  }
  for (const content of ["2001:DB8::1", "2001:db8:0::1", "::1", "fe80::1", "fd00::1", "100::", "::ffff:192.0.2.1", "192.0.2.1", "2001:db8::1%eth0", "x"]) {
    fails(rec("a.4rtofl.org", "AAAA", content), /IPv6/);
  }
  for (const content of ["Example.net", "example.net.", "example", "192.0.2.1 x", "*.example.net", "http://example.net"]) {
    fails(rec("a.4rtofl.org", "CNAME", content), /ホスト名/);
    fails(rec("a.4rtofl.org", "NS", content), /ホスト名/);
  }
  fails(rec("a.4rtofl.org", "CNAME", "a.4rtofl.org"), /自分の名前/);
  fails(rec("a.4rtofl.org", "CNAME", "x.cfargotunnel.com"), /プロキシ/);
  for (const content of ["", " a", "a ", '"a"', 'a"b', "a\\b", "a\nb", "日本語"]) fails(rec("a.4rtofl.org", "TXT", content), /半角/);
  fails(rec("a.4rtofl.org", "TXT", "x".repeat(2049)), /長すぎる/);
  fails(rec("gasho.app", "NS"), /Cloudflare が決める/);
  fails(rec("4rtofl.org", "NS"), /Cloudflare が決める/);
});

test("メールの保護: MX と、SPF、DKIM、DMARC などの値は、どのドメインでも断る", () => {
  for (const type of ["MX", "mx", " MX", "SPF"]) fails(rec("a.gasho.app", type, "mx.example.net"), /メール/);
  const values = ["v=spf1 -all", "V=SPF1 -all", "v=spf1", "v = spf1 -all", "v=sp f1 -all", "spf2.0/pra -all", "v=DKIM1; p=x", "v=DMARC1; p=none", "v=STSv1; id=1", "v=TLSRPTv1; rua=x", "x v=spf1 -all"];
  for (const content of values) {
    for (const name of ["a.gasho.app", "4rtofl.org"]) fails(rec(name, "TXT", content), /メールの認証/);
  }
  // 引用符で囲む、分ける、別の書き方に直す形は、使える文字で断る。
  for (const content of ['"v=spf1 -all"', '"v=sp" "f1 -all"', "\\118=spf1 -all", "\tv=spf1 -all"]) {
    fails(rec("a.4rtofl.org", "TXT", content), /半角/);
  }
});

test("メールの保護: メールに使う名前は、種類と大文字小文字にかかわらず断る", () => {
  const names = [
    "_dmarc.4rtofl.org",
    "_dmarc.a.4rtofl.org",
    "_dmarc.gasho.app",
    "_domainkey.4rtofl.org",
    "default._domainkey.4rtofl.org",
    "default._domainkey.a.gasho.app",
    "_xserver-verify.4rtofl.org",
    "_mta-sts.4rtofl.org",
    "mta-sts.4rtofl.org",
    "_smtp._tls.4rtofl.org",
    "_submission._tcp.4rtofl.org",
    "autoconfig.4rtofl.org",
    "autodiscover.4rtofl.org",
    "x.autodiscover.4rtofl.org",
    "product.4rtofl.org",
    "www.product.4rtofl.org",
  ];
  const mail = { "mail/subdomains.json": { subdomains: ["product"] } };
  for (const name of names) {
    for (const type of ["A", "CNAME", "NS", "TXT"]) {
      fails(rec(name, type), /メールに使っている名前/, {}, mail);
      // 大文字と、末尾の「.」で、すり抜けられない。
      fails(rec(name.toUpperCase(), type), /小文字/, {}, mail);
      fails(rec(`${name}.`, type), /小文字/, {}, mail);
    }
  }
  // メールのサブドメインでなければ、書ける。似ているだけの名前も、断らない。
  passes(rec("product.4rtofl.org"));
  passes(rec("product.gasho.app"), {}, mail);
  passes(rec("myproduct.4rtofl.org"), {}, mail);
});

test("メールの保護: あとからメールのサブドメインを足しても、ぶつかれば断る", () => {
  const before = filesOf([rec("product.4rtofl.org")]);
  const head = filesOf([rec("product.4rtofl.org")], {}, { "mail/subdomains.json": { subdomains: ["product"] } });
  assert.equal(checkReport({ head: before }).ok, true);
  assert.equal(checkReport({ head, before }).ok, false);
});

test("証明書の検証用の名前は、書けない。誤りの文面にも、本当の名前を出さない", () => {
  const name = `_${HEX}.a.4rtofl.org`;
  for (const type of ["CNAME", "TXT"]) fails(rec(name, type), /公開できない/);
  assert.equal(errorsOf([rec(name, "CNAME")]).join().includes(HEX), false);
  assert.equal(publicName(`_${HEX.toUpperCase()}.A.4rtofl.org.`), "_<32hex>.a.4rtofl.org");
  assert.equal(publicName("foo.4rtofl.org"), "foo.4rtofl.org");
});

test("ぶつかり: CNAME とほかの種類、NS の下の名前", () => {
  const both = (...records) => errorsOf(sorted(records)).filter((error) => error.includes("同時には置けない")).length;
  const a = "a.4rtofl.org";
  assert.equal(both(rec(a), rec(a, "CNAME")), 1);
  assert.equal(both(rec(a, "TXT"), rec(a, "CNAME")), 1);
  assert.equal(both(rec(a, "CNAME"), rec(a, "CNAME", "example.com")), 1);
  assert.equal(both(rec(a, "NS"), rec(`b.${a}`)), 1);
  assert.equal(both(rec(a, "NS"), rec(a, "TXT")), 1);
  assert.equal(both(rec(a, "NS"), rec(a, "NS", "ns2.example.net"), rec(`x${a}`)), 0);
  assert.equal(both(rec(a), rec(a, "TXT")), 0);
  // ドメインそのものの CNAME は、TXT と並べて置ける。アドレスとは置けない。
  assert.equal(both(rec("gasho.app", "CNAME"), rec("gasho.app", "TXT")), 0);
  assert.equal(both(rec("gasho.app", "CNAME"), rec("gasho.app")), 1);
  assert.equal(clashes(rec("4rtofl.org", "CNAME"), { type: "MX", name: "4rtofl.org" }, "4rtofl.org"), false);
});

test("ぶつかり: hostnames.json のホスト名とルート", () => {
  const options = { hostnames: { "h.gasho.app": "foo" }, routes: { "r.gasho.app/x/*": "foo" } };
  for (const name of ["h.gasho.app", "r.gasho.app"]) {
    for (const type of ["A", "AAAA", "CNAME", "NS"]) fails(rec(name, type), /hostnames\.json/, options);
    passes(rec(name, "TXT"), options);
  }
  fails(rec("h.gasho.app", "NS"), /hostnames\.json/, { hostnames: { "x.h.gasho.app": "foo" } });
  passes(rec("x.h.gasho.app"), options);
});

test("known_records: 種類と名前だけを書く。検証用の名前は、伏せた形で書く", () => {
  const known = (known_records) => errorsOf([], { account: { known_records } });
  assert.deepEqual(known([{ name: "4rtofl.org", type: "MX" }, { name: "4rtofl.org", type: "TXT" }, { name: "_<32hex>.4rtofl.org", type: "CNAME" }, { name: "_dmarc.4rtofl.org", type: "TXT" }]), []);
  const secret = known([{ name: `_${HEX}.4rtofl.org`, type: "CNAME" }]);
  assert.ok(secret[0].includes("_<32hex>"));
  assert.equal(secret.join().includes(HEX), false);
  for (const bad of [{}, [{ name: "4rtofl.org" }], [{ content: "x", name: "4rtofl.org", type: "MX" }], [{ name: "4rtofl.org", type: "mx" }], [{ name: "4RTOFL.org", type: "MX" }], [{ name: "a.example.com", type: "A" }], [{ name: "a<32hex>.4rtofl.org", type: "A" }]]) {
    assert.notDeepEqual(known(bad), [], JSON.stringify(bad));
  }
  assert.ok(known([{ name: "b.4rtofl.org", type: "A" }, { name: "a.4rtofl.org", type: "A" }])[0].includes("順に並べ"));
});

// ---- レベル ----

const text = (records) => canonical({ records });
const levelOf = (main, head, account = canonical(ACCOUNT)) => {
  const files = (value) => new Map([...(value === undefined ? [] : [[PATH, value]]), ...(account === undefined ? [] : [[ACCOUNT_PATH, account]])]);
  return judge([PATH], 1, LEVELS, MEMBERS, { main: files(main), head: files(head) });
};

test("レベル: ふつうのレコードを足す、変える、消すのは、レベル2", () => {
  const a = rec("a.4rtofl.org");
  const keep = rec("gasho.app", "TXT");
  for (const [before, after] of [
    [[keep], [a, keep]],
    [[a, keep], [{ ...a, content: "192.0.2.9" }, keep]],
    [[a, keep], [{ ...a, purpose: "別の用途" }, keep]],
    [[a, keep], [keep]],
    [[a, keep], [a, keep]],
    [[], [rec("x._y.a.gasho.app", "TXT")]],
  ]) {
    const judgement = levelOf(text(before), text(after));
    assert.equal(judgement.level, 2, JSON.stringify(after));
    assert.equal(isApproved(judgement, ["bob"], "alice"), true);
    assert.equal(isApproved(judgement, [], "alice"), false);
  }
});

test("レベル: ドメインそのもの、NS、証明書に関わるものは、足しても、変えても、消しても、レベル3", () => {
  const sensitive = [
    rec("4rtofl.org", "TXT"),
    rec("gasho.app"),
    rec("GASHO.APP.", "TXT"),
    rec("a.4rtofl.org", "NS"),
    rec("a.4rtofl.org", "CAA", "0 issue x"),
    rec("a.4rtofl.org", "MX", "x"),
    rec("a.4rtofl.org", "a", "x"),
    rec("_acme-challenge.4rtofl.org", "TXT"),
    rec("_acme-challenge.a.gasho.app", "CNAME"),
    rec("_ACME-challenge.a.gasho.app", "CNAME"),
    rec("_anything.gasho.app", "TXT"),
    rec("x._anything.gasho.app", "CNAME"),
    rec("a.example.com"),
  ];
  const plain = rec("a.4rtofl.org");
  for (const item of sensitive) {
    for (const [before, after] of [
      [[], [item]],
      [[item], []],
      [[item], [{ ...item, content: "changed" }]],
      [[item], [{ ...item, purpose: "changed" }]],
      // ふつうのレコードに見せかける変更と、その逆。
      [[item], [plain]],
      [[plain], [item]],
    ]) {
      const judgement = levelOf(text(before), text(after));
      assert.equal(judgement.level, 3, JSON.stringify([before, after]));
      assert.equal(isApproved(judgement, ["bob"], "alice"), false);
    }
    // 変わっていないものは、判定に入らない。
    assert.equal(levelOf(text([item]), text([item, plain])).level, 2);
  }
});

test("レベル: 読めないか、形が合わなければ、レベル3", () => {
  const good = text([rec("a.4rtofl.org")]);
  const bads = [
    undefined,
    null,
    "{",
    '{"records":[]}',
    canonical([]),
    canonical({}),
    canonical({ records: {} }),
    canonical({ other: 1, records: [] }),
    canonical({ records: [null] }),
    canonical({ records: [{ ...rec("a.4rtofl.org"), proxied: false }] }),
    canonical({ records: [{ ...rec("a.4rtofl.org"), name: 1 }] }),
  ];
  for (const bad of bads) {
    assert.equal(levelOf(bad, good).level, 3, String(bad));
    assert.equal(levelOf(good, bad).level, 3, String(bad));
  }
  assert.equal(levelOf(good, good).level, 2);
  for (const account of [undefined, null, "{", canonical({}), canonical({ zones: "4rtofl.org" }), canonical({ zones: [1] })]) {
    assert.equal(levelOf(good, good, account ?? null).level, 3, String(account));
  }
  assert.equal(judge([PATH], 1, LEVELS, MEMBERS).level, 3);
});

test("レベル: 使えるドメインは、main のものを使う", () => {
  // Pull Request の中で zones を書き換えても、ドメインそのものだと分かる。
  const main = new Map([[PATH, text([])], [ACCOUNT_PATH, canonical(ACCOUNT)]]);
  const head = new Map([[PATH, text([rec("gasho.app")])], [ACCOUNT_PATH, canonical({ ...ACCOUNT, zones: ["app"] })]]);
  assert.equal(judge([PATH], 1, LEVELS, MEMBERS, { main, head }).files[0].level, 3);
});

test("規則: dns の規則には、変数を書けない", () => {
  const rule = (path) => errorsOf([], {}, { "levels.json": { default: 3, rules: [{ level: "dns", path }] } });
  assert.deepEqual(rule(PATH), []);
  assert.ok(rule("cloudflare/{member}.json")[0].includes("変数を書けない"));
});

// ---- 変更の検査 ----

test("変更: 操作の一覧には、種類と名前だけを書く", () => {
  const before = filesOf(sorted([rec("a.4rtofl.org"), rec("b.4rtofl.org"), rec("c.4rtofl.org", "TXT", "secret-looking")]));
  const head = filesOf(sorted([rec("a.4rtofl.org", "A", "192.0.2.77"), rec("b.4rtofl.org"), rec("d.4rtofl.org", "CNAME")]));
  const report = checkReport({ head, before, changedPaths: [PATH], applicantId: 1 });
  assert.equal(report.ok, true, report.lines.join("\n"));
  const output = report.lines.join("\n");
  for (const line of ["DNS A a.4rtofl.org の変更", "DNS TXT c.4rtofl.org の削除", "DNS CNAME d.4rtofl.org の追加"]) assert.ok(output.includes(line), line);
  for (const value of ["192.0.2", "secret-looking", "example.net", "b.4rtofl.org"]) assert.equal(output.includes(value), false, value);
});

test("変更: ファイルは消せない。一度に消せる数には、上限がある", () => {
  const many = ["a", "b", "c", "d"].map((name) => rec(`${name}.4rtofl.org`));
  const run = (after) => checkReport({ head: filesOf(after), before: filesOf(many) });
  assert.ok(run(undefined).lines.join().includes("ファイルは消せない"));
  assert.ok(run([]).lines.join().includes("4 件"));
  assert.equal(run(many.slice(0, 1)).ok, true);
  // 値を変えるだけなら、数えない。
  assert.equal(run(many.map((item) => ({ ...item, content: "192.0.2.50" }))).ok, true);
});

// ---- 計画と照合 ----

const ZONE = "4rtofl.org";
let count = 0;
const live = (record, rest = {}) => ({ id: `id-${(count += 1)}`, ttl: 300, proxied: false, comment: null, readOnly: false, type: "A", ...record, ...rest });
const ours = (record, rest) => live(record, { comment: RECORD_TAG, ...rest });
const plan = (wanted, records) => planRecords({ zone: ZONE, wanted, records });
const ops = (result) => ["clear", "write", "remove"].flatMap((step) => result[step].map((item) => `${step} ${item.op} ${item.type} ${item.name}`));

test("計画: 作る、直す、消す。同じなら何もしない", () => {
  const a = rec(`a.${ZONE}`);
  assert.deepEqual(ops(plan([a], [])), [`write create A a.${ZONE}`]);
  assert.deepEqual(plan([a], []).write[0].record, { type: "A", name: a.name, content: a.content, ttl: 300, proxied: false, comment: "pami:dns" });
  assert.deepEqual(ops(plan([a], [ours(a)])), []);
  assert.deepEqual(ops(plan([a], [ours({ ...a, name: `A.${ZONE}.` })])), []);
  assert.deepEqual(ops(plan([a], [ours({ ...a, content: "192.0.2.9" })])), [`write update A a.${ZONE}`]);
  for (const drift of [{ proxied: true }, { ttl: 60 }]) assert.deepEqual(ops(plan([a], [ours(a, drift)])), [`write update A a.${ZONE}`]);
  assert.deepEqual(ops(plan([], [ours(a)])), [`remove delete A a.${ZONE}`]);
  // TXT は、分けて返ってきても、同じ値だと分かる。
  const txt = rec(`t.${ZONE}`, "TXT", "x".repeat(300));
  const sent = plan([txt], []).write[0].record.content;
  assert.equal(sent, `"${"x".repeat(255)}" "${"x".repeat(45)}"`);
  assert.deepEqual(ops(plan([txt], [ours({ ...txt, content: sent })])), []);
});

test("計画: 同じ名前に、複数の値を置ける", () => {
  const [one, two, three] = ["192.0.2.1", "192.0.2.2", "192.0.2.3"].map((content) => rec(`a.${ZONE}`, "A", content));
  const result = plan([two, three], [ours(one), ours(two)]);
  assert.deepEqual(ops(result), [`write update A a.${ZONE}`]);
  assert.equal(result.write[0].record.content, three.content);
  assert.deepEqual(ops(plan([two], [ours(one), ours(two)])), [`remove delete A a.${ZONE}`]);
});

test("計画: 種類が変わるときは、ぶつかる古いレコードを先に消す", () => {
  const name = `a.${ZONE}`;
  assert.deepEqual(ops(plan([rec(name)], [ours(rec(name, "CNAME"))])), [`clear delete CNAME ${name}`, `write create A ${name}`]);
  assert.deepEqual(ops(plan([rec(name, "TXT")], [ours(rec(name))])), [`write create TXT ${name}`, `remove delete A ${name}`]);
});

test("計画: この仕組みが作ったのではないレコードには、触らない", () => {
  const a = rec(`a.${ZONE}`);
  const hands = [{ comment: null }, { comment: "pami:mail" }, { comment: "pami:dns " }, { comment: "PAMI:DNS" }, { comment: RECORD_TAG, readOnly: true }];
  for (const hand of hands) {
    // 定義になくても、消さない。同じ名前が定義にあっても、直さずに知らせる。
    assert.deepEqual(ops(plan([], [live(a, hand)])), []);
    for (const existing of [a, { ...a, content: "192.0.2.9" }, rec(a.name, "CNAME")]) {
      const result = plan([a], [live(existing, hand)]);
      assert.deepEqual(ops(result), []);
      assert.equal(result.conflicts.length, 1);
      assert.equal(/192\.0|example/.test(result.conflicts[0]), false);
    }
  }
  // 手で作ったものとぶつかっているあいだは、前に作ったものも動かさない。
  assert.deepEqual(ops(plan([a], [live({ ...a, content: "192.0.2.9" }), ours({ ...a, content: "192.0.2.8" })])), []);
  // 目印が付いていても、メール用のレコードは消さない。
  for (const mail of [live({ type: "MX", name: ZONE, content: "x" }), live(rec(ZONE, "TXT", '"v=spf1 -all"')), live(rec(`_dmarc.${ZONE}`, "TXT")), live(rec(`default._domainkey.${ZONE}`, "TXT"))]) {
    assert.deepEqual(ops(plan([], [{ ...mail, comment: RECORD_TAG }])), []);
  }
  // NS で任せる名前の下に、手で作ったものがあるとき。
  assert.equal(plan([rec(a.name, "NS")], [live(rec(`b.${a.name}`))]).conflicts.length, 1);
});

test("計画: TXT は、手で作った別の値と並べて置ける。同じ値なら、知らせる", () => {
  const apex = (content) => rec(ZONE, "TXT", content);
  const hand = [live(apex('"v=spf1 -all"')), live({ type: "CNAME", name: ZONE, content: "x.example.net" }), live({ type: "MX", name: ZONE, content: "mx.example.net" })];
  assert.deepEqual(ops(plan([apex("one")], hand)), [`write create TXT ${ZONE}`]);
  const result = plan([apex("one"), apex("two")], [...hand, live(apex('"one"'))]);
  assert.deepEqual(result.write.map((item) => item.record.content), ['"two"']);
  assert.equal(result.conflicts.length, 1);
});

test("照合: 定義にないレコードだけを、種類と名前で知らせる", () => {
  const records = [
    live(rec(`hand.${ZONE}`)),
    live(rec(`hand.${ZONE}`, "A", "192.0.2.2")),
    live(rec(`known.${ZONE}`)),
    live(rec(`known.${ZONE}`, "TXT")),
    live({ type: "CNAME", name: `_${HEX}.${ZONE}`, content: "x" }),
    live({ type: "CNAME", name: `_${HEX}.other.${ZONE}`, content: "x" }),
    live(rec(`site.${ZONE}`, "AAAA"), { readOnly: true }),
    live({ type: "AAAA", name: `worker.${ZONE}`, content: "100::", proxied: true }),
    live(rec(`worker.${ZONE}`, "TXT")),
    live({ type: "MX", name: `product.${ZONE}`, content: "x" }, { comment: "pami:mail" }),
    live(rec(`fake.${ZONE}`), { comment: "pami:mail" }),
    ours(rec(`mine.${ZONE}`)),
  ];
  const knownRecords = [{ name: `_<32hex>.${ZONE}`, type: "CNAME" }, { name: `known.${ZONE}`, type: "A" }];
  assert.deepEqual(undefinedRecords(records, { knownRecords, hostnames: [`worker.${ZONE}`] }), [
    `DNS A fake.${ZONE} が、定義にない`,
    `DNS A hand.${ZONE} が、定義にない`,
    `DNS CNAME _<32hex>.other.${ZONE} が、定義にない`,
    `DNS TXT known.${ZONE} が、定義にない`,
    `DNS TXT worker.${ZONE} が、定義にない`,
  ]);
});
