// 一般の DNS のレコードの反映と照合を、にせの Cloudflare につないで確かめる。

import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudflareApi } from "../../tools/lib/cloudflare/api.mjs";
import { cloudflareFiles, defaultFiles } from "../../tools/test/helpers.mjs";
import { createCf } from "../src/cf.mjs";
import { CloudflareDns } from "../src/cloudflare.mjs";
import { createDnsRecords } from "../src/dns-records.mjs";
import { createDns } from "../src/dns.mjs";
import { ACCOUNT_ID, FakeCloudflareApi, TOKENS } from "./fake-cf-api.mjs";
import { FakeCloudflare, TOKEN } from "./fake-cloudflare.mjs";
import { guarded, keyFor } from "./keys.mjs";

const TAG = "pami:dns";
const HEX = "0123456789abcdef0123456789abcdef";
const SHA = "main1";
const rec = (name, type = "A", content = "192.0.2.1") => ({ content, name, purpose: "テスト", type });
const sorted = (records) => [...records].sort((a, b) => ([a.name, a.type, a.content].join("\n") < [b.name, b.type, b.content].join("\n") ? -1 : 1));
const mine = (name, type = "A", content = "192.0.2.1") => ({ name, type, content, ttl: 300, proxied: false, comment: TAG });

// zones は、ドメインから、今あるレコードの配列への対応。
function setup({ dns = [], org = [], app = [], mode = "apply", account = {}, files = {} } = {}) {
  const zones = { "4rtofl.org": new FakeCloudflare(org, "zone-org"), "gasho.app": new FakeCloudflare(app, "zone-app") };
  const context = { zones, sha: SHA, hidden: new Set(), definitions: 0 };
  context.files = (records) => defaultFiles({ ...cloudflareFiles({}, { dns: records && sorted(records), account }), ...files });
  context.main = context.files(dns);
  const fetchImpl = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/client/v4/zones") {
      if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return Response.json({ success: false }, { status: 403 });
      const name = searchParams.get("name");
      const found = zones[name] && !context.hidden.has(name) ? [{ id: zones[name].zoneId, name }] : [];
      return Response.json({ success: true, result: found });
    }
    return Object.values(zones).find((zone) => pathname.startsWith(`/client/v4/zones/${zone.zoneId}/`)).fetch(url, init);
  };
  context.env = {
    CLOUDFLARE_API_TOKEN: TOKEN,
    CLOUDFLARE_ZONE_ID: "zone-org",
    CLOUDFLARE_MODE: mode,
    KEY_TO_PAMI: keyFor("pami-dns", "pami"),
    PAMI: guarded(keyFor("pami-dns", "pami"), {
      definitions: () => ((context.definitions += 1), { sha: context.sha, files: Object.entries(context.main) }),
    }),
  };
  const records = createDnsRecords({ fetch: fetchImpl });
  context.reflect = (sha = SHA) => records.reflect(context.env, sha);
  context.check = (sha = SHA) => records.check(context.env, sha);
  context.sync = (request) =>
    createDns({ cloudflare: (env) => new CloudflareDns({ token: env.CLOUDFLARE_API_TOKEN, zoneId: env.CLOUDFLARE_ZONE_ID, fetchImpl }) }).sync(context.env, request);
  context.writes = () => Object.values(zones).flatMap((zone) => zone.requests.filter((line) => !line.startsWith("GET ")));
  context.names = (zone) => zones[zone].records.map((record) => `${record.type} ${record.name}`);
  return context;
}

test("反映: 両方のドメインに、プロキシなしで作る。もう一度動かしても、何もしない", async () => {
  const context = setup({ dns: [rec("a.4rtofl.org"), rec("b.gasho.app", "TXT", "hello")] });
  const result = await context.reflect();
  assert.deepEqual(result, { moved: false, failed: false, lines: ["- DNS A a.4rtofl.org を作る（済み）", "- DNS TXT b.gasho.app を作る（済み）"] });
  const [a] = context.zones["4rtofl.org"].records;
  assert.deepEqual([a.content, a.proxied, a.ttl, a.comment], ["192.0.2.1", false, 300, TAG]);
  assert.equal(context.zones["gasho.app"].records[0].content, '"hello"');
  const before = context.writes().length;
  assert.deepEqual(await context.reflect(), { moved: false, failed: false, lines: [] });
  assert.equal(context.writes().length, before);
  assert.deepEqual(await context.check(), { moved: false, failed: false, notices: [], pending: [] });
});

test("反映: 値を直し、定義から消えたものを消す。結果に、値と ID を書かない", async () => {
  const context = setup({ dns: [rec("a.4rtofl.org", "A", "192.0.2.77")], org: [mine("a.4rtofl.org"), mine("old.4rtofl.org")] });
  const pending = await context.check();
  assert.deepEqual(pending.pending, ["DNS A a.4rtofl.org が、定義と違う", "DNS A old.4rtofl.org が、まだ消えていない"]);
  const result = await context.reflect();
  assert.deepEqual(result.lines, ["- DNS A a.4rtofl.org を直す（済み）", "- DNS A old.4rtofl.org を消す（済み）"]);
  assert.deepEqual(context.names("4rtofl.org"), ["A a.4rtofl.org"]);
  assert.equal(/192\.0|r\d|zone-/.test(JSON.stringify([result, pending])), false);
});

test("plan: することを書くだけで、書き換えない。書き忘れと書き間違いも、plan になる", async () => {
  for (const mode of ["plan", undefined, "", "Apply", "APPLY"]) {
    const org = [mine("a.4rtofl.org", "A", "192.0.2.9"), mine("old.4rtofl.org"), mine("c.4rtofl.org", "CNAME", "x.example.net")];
    const context = setup({ dns: [rec("a.4rtofl.org"), rec("c.4rtofl.org"), rec("new.gasho.app")], org, mode: mode ?? null });
    const result = await context.reflect();
    assert.deepEqual(context.writes(), [], String(mode));
    assert.equal(result.failed, false);
    assert.equal(result.lines.length, 5);
    assert.ok(result.lines.every((line) => line.endsWith("（計画だけ）")));
  }
});

test("plan: メール用のレコードの反映は、影響を受けない", async () => {
  const org = [
    { type: "MX", name: "4rtofl.org", content: "sv1.example.net", priority: 10 },
    { type: "TXT", name: "4rtofl.org", content: '"v=spf1 +mx ~all"' },
    { type: "TXT", name: "_dmarc.4rtofl.org", content: '"v=DMARC1; p=none"' },
  ];
  for (const mode of ["plan", "apply", null]) {
    const context = setup({ dns: [rec("a.4rtofl.org")], org, mode });
    const result = await context.sync({ subdomains: [{ name: "product", dkim: null }], remove: true });
    assert.equal(result.failed, false);
    assert.deepEqual(context.names("4rtofl.org").slice(3), ["MX product.4rtofl.org", "TXT product.4rtofl.org"]);
    // メール側は、一般の定義を読まない。一般の側は、メール用のレコードに触らず、知らせもしない。
    assert.equal(context.definitions, 0);
    context.main = context.files([]);
    assert.deepEqual((await context.reflect()).lines, []);
    assert.deepEqual((await context.check()).notices, ["DNS MX 4rtofl.org が、定義にない", "DNS TXT 4rtofl.org が、定義にない", "DNS TXT _dmarc.4rtofl.org が、定義にない"]);
    // 一般のレコードがあっても、メールの反映は消さない。
    context.zones["4rtofl.org"].records.push({ id: "x", ...mine("t.4rtofl.org", "TXT", '"hello"') });
    await context.sync({ subdomains: [], remove: true });
    assert.deepEqual(context.names("4rtofl.org").slice(3), ["TXT t.4rtofl.org"]);
  }
});

test("目印のないレコードは、直さない、消さない。知らせるだけ", async () => {
  const org = [
    { name: "hand.4rtofl.org", type: "A", content: "192.0.2.50", comment: null },
    { name: "a.4rtofl.org", type: "A", content: "192.0.2.51", comment: "手作業" },
    { name: "product.4rtofl.org", type: "MX", content: "sv1.example.net", comment: "pami:mail" },
    { name: "site.4rtofl.org", type: "AAAA", content: "100::", proxied: true, comment: TAG, meta: { read_only: true } },
    { name: `_${HEX}.4rtofl.org`, type: "CNAME", content: "x.example.net" },
  ];
  const context = setup({ dns: [rec("a.4rtofl.org"), rec("site.4rtofl.org")], org });
  const result = await context.reflect();
  assert.deepEqual(context.writes().filter((line) => !line.startsWith("POST ")), []);
  assert.deepEqual(context.names("4rtofl.org").slice(0, 5), org.map((record) => `${record.type} ${record.name}`));
  // ぶつかりは、失敗にせずに知らせる。
  assert.equal(result.failed, false);
  assert.ok(result.lines[0].startsWith("- DNS A a.4rtofl.org は、"));
  const { notices } = await context.check();
  assert.ok(notices.includes("DNS A hand.4rtofl.org が、定義にない"));
  assert.ok(notices.includes("DNS CNAME _<32hex>.4rtofl.org が、定義にない"));
  assert.ok(notices.some((line) => line.startsWith("DNS A a.4rtofl.org は、")));
  assert.equal(notices.some((line) => line.includes("product") || line.includes("AAAA site")), false);
  assert.equal(JSON.stringify([result, notices]).includes(HEX), false);

  // 既知として書いたものは、知らせない。
  const quiet = setup({ org: org.slice(0, 1), account: { known_records: [{ name: "hand.4rtofl.org", type: "A" }] } });
  assert.deepEqual((await quiet.check()).notices, []);
});

test("ぶつかって作れないときは、前のレコードを消さない。手作りのものがなくなれば、置き換える", async () => {
  const hand = { name: "status.4rtofl.org", type: "TXT", content: '"hand"' };
  const org = [mine("status.4rtofl.org"), hand];
  const context = setup({ dns: [rec("status.4rtofl.org", "CNAME", "x.example.net")], org, account: { known_records: [{ name: hand.name, type: "TXT" }] } });
  const notice = "DNS CNAME status.4rtofl.org は、この仕組みが作ったのではない DNS TXT status.4rtofl.org と、同時には置けないので、直さなかった。前に作った DNS A status.4rtofl.org は、消さずに残す。管理者が確かめる";
  assert.deepEqual(await context.reflect(), { moved: false, failed: false, lines: [`- ${notice}`] });
  assert.deepEqual(context.writes(), []);
  assert.deepEqual(context.names("4rtofl.org"), ["A status.4rtofl.org", "TXT status.4rtofl.org"]);
  // 次の反映でも消さないので、「まだ消えていない」とは書かない。残していることは、知らせに書く。
  assert.deepEqual(await context.check(), { moved: false, failed: false, notices: [notice], pending: [] });

  context.zones["4rtofl.org"].records.pop();
  assert.deepEqual((await context.check()).pending, ["DNS CNAME status.4rtofl.org が、まだない", "DNS A status.4rtofl.org が、まだ消えていない"]);
  assert.equal((await context.reflect()).failed, false);
  assert.deepEqual(context.names("4rtofl.org"), ["CNAME status.4rtofl.org"]);
});

test("消す: 1回の上限を、両方のドメインを合わせて数える。超えたら、作る操作も始めない", async () => {
  const org = ["a", "b"].map((name) => mine(`${name}.4rtofl.org`));
  const app = ["c", "d"].map((name) => mine(`${name}.gasho.app`));
  const context = setup({ dns: [rec("new.4rtofl.org")], org, app });
  const result = await context.reflect();
  assert.equal(result.failed, true);
  assert.ok(result.lines[0].includes("4 件"));
  assert.deepEqual(context.writes(), []);
  const enough = setup({ dns: [rec("new.4rtofl.org")], org, app, account: { max_deletions: 4 } });
  assert.equal((await enough.reflect()).failed, false);
  assert.deepEqual([...enough.names("4rtofl.org"), ...enough.names("gasho.app")], ["A new.4rtofl.org"]);
});

test("消す: 読めないドメインがあるあいだは、消す数が決まらないので、消さない。ぶつからないものは書く", async () => {
  const org = [mine("a.4rtofl.org"), mine("b.4rtofl.org"), mine("turn.4rtofl.org")];
  const app = ["c", "d"].map((name) => mine(`${name}.gasho.app`));
  const dns = [rec("new.4rtofl.org"), rec("turn.4rtofl.org", "CNAME", "x.example.net")];
  // 全部で 5 件。1回の上限（3）を超えるが、読めるドメインだけを数えると、超えない。
  const context = setup({ dns, org, app });
  context.zones["gasho.app"].down = true;
  const result = await context.reflect();
  assert.equal(result.failed, true);
  // 前のものを消さないと作れないものは、作る操作も送らない。
  assert.deepEqual(context.names("4rtofl.org"), ["A a.4rtofl.org", "A b.4rtofl.org", "A turn.4rtofl.org", "A new.4rtofl.org"]);
  assert.ok(result.lines.some((line) => line.includes("読めないドメインがあるので") && line.includes("3 件")), result.lines.join("\n"));
  assert.equal(result.lines.some((line) => line.includes("CNAME turn.4rtofl.org を作る")), false);
  // 読めるようになると、全部を数えて、上限で止まる。
  context.zones["gasho.app"].down = false;
  const again = await context.reflect();
  assert.ok(again.failed && again.lines[0].includes("5 件"));
  assert.equal(context.names("4rtofl.org").length + context.names("gasho.app").length, 6);

  const enough = setup({ dns, org, app, account: { max_deletions: 5 } });
  enough.zones["gasho.app"].down = true;
  await enough.reflect();
  enough.zones["gasho.app"].down = false;
  assert.equal((await enough.reflect()).failed, false);
  assert.deepEqual([...enough.names("4rtofl.org"), ...enough.names("gasho.app")].sort(), ["A new.4rtofl.org", "CNAME turn.4rtofl.org"]);
});

test("目印が付いていても、メールのサブドメインのレコードは消さない", async () => {
  const org = [mine("product.4rtofl.org"), mine("autoconfig.4rtofl.org"), mine("old.4rtofl.org")];
  const context = setup({ org, files: { "mail/subdomains.json": { subdomains: ["product"] } } });
  assert.equal((await context.reflect()).failed, false);
  assert.deepEqual(context.names("4rtofl.org"), ["A product.4rtofl.org", "A autoconfig.4rtofl.org"]);
  assert.deepEqual((await context.check()).notices, ["DNS A autoconfig.4rtofl.org が、定義にない", "DNS A product.4rtofl.org が、定義にない"]);
});

test("一覧: 読んでいるあいだにずれたら、足りない一覧を返さずに、誤りにする", async () => {
  const all = Array.from({ length: 101 }, (_, i) => ({ id: `r${i + 1}`, ...mine(`n${i}.4rtofl.org`) }));
  const list = (pages) => {
    let page = 0;
    const fetchImpl = async () => {
      const [result, total_count] = pages[page++] ?? [[], 0];
      return Response.json({ success: true, result, result_info: { total_count } });
    };
    return new CloudflareDns({ token: "x", zoneId: "x", fetchImpl }).listAll();
  };
  assert.equal((await list([[all.slice(0, 100), 101], [all.slice(100), 101]])).length, 101);
  assert.deepEqual(await list([[[], 0]]), []);
  // 同じレコードが2回出て、最後の1件が抜ける。
  await assert.rejects(list([[all.slice(0, 100), 101], [all.slice(99, 100), 101]]), /一覧/);
  // 途中で件数が変わる。
  await assert.rejects(list([[all.slice(0, 100), 102], [all.slice(100), 101]]), /一覧/);
  // 件数より多く返る。
  await assert.rejects(list([[all.slice(0, 2), 1]]), /一覧/);
  await assert.rejects(list([[all.slice(0, 100), 101], [[], 101]]), /一覧/);
});

test("片方のドメインを読めなくても、もう片方は反映する", async () => {
  for (const spoil of [(c) => (c.zones["4rtofl.org"].down = true), (c) => c.hidden.add("4rtofl.org"), (c) => (c.zones["4rtofl.org"].total = 99)]) {
    const context = setup({ dns: [rec("a.4rtofl.org"), rec("b.gasho.app")], org: [mine("old.4rtofl.org")] });
    spoil(context);
    const result = await context.reflect();
    assert.equal(result.failed, true);
    assert.ok(result.lines[0].startsWith("- ドメイン 4rtofl.org の DNS を読む: 失敗した"));
    // 読めなかったドメインには、書かない。
    assert.deepEqual(context.names("4rtofl.org"), ["A old.4rtofl.org"]);
    assert.deepEqual(context.names("gasho.app"), ["A b.gasho.app"]);
    const check = await context.check();
    assert.equal(check.failed, true);
    assert.equal(check.notices.length, 1);
    assert.deepEqual(check.pending, []);
  }
});

test("書き込みに失敗したドメインでは、消す操作に進まない。もう片方は続ける", async () => {
  const context = setup({ dns: [rec("a.4rtofl.org"), rec("b.gasho.app")], org: [mine("old.4rtofl.org")], app: [mine("old.gasho.app")] });
  context.zones["4rtofl.org"].broken.add("a.4rtofl.org");
  const result = await context.reflect();
  assert.equal(result.failed, true);
  assert.ok(result.lines[0].startsWith("- DNS A a.4rtofl.org を作る: 失敗した"));
  assert.equal(result.lines.join().includes("192.0.2"), false);
  assert.deepEqual(context.names("4rtofl.org"), ["A old.4rtofl.org"]);
  assert.deepEqual(context.names("gasho.app"), ["A b.gasho.app"]);
});

test("渡されるのは合図だけ。main が違えば、何もしない。定義に誤りがあれば、断る", async () => {
  const context = setup({ dns: [rec("a.4rtofl.org")] });
  assert.equal((await context.reflect("old")).moved, true);
  assert.equal((await context.check("old")).moved, true);
  assert.deepEqual(Object.values(context.zones).flatMap((zone) => zone.requests), []);
  // 受付の Worker が渡した定義も、自分で検査し直す。メールの名前は、ここでも断る。
  context.main = context.files([rec("_dmarc.4rtofl.org", "TXT", "x")]);
  await assert.rejects(context.reflect(), /定義ファイルに誤りがある/);
  assert.deepEqual(context.writes(), []);
});

test("dns.json がまだないか、鍵がないとき", async () => {
  const none = setup({ dns: undefined });
  none.main = none.files(undefined);
  assert.deepEqual(await none.reflect(), { moved: false, failed: false, lines: [] });
  assert.deepEqual(Object.values(none.zones).flatMap((zone) => zone.requests), []);
  const noKey = setup({ dns: [rec("a.4rtofl.org")] });
  delete noKey.env.CLOUDFLARE_API_TOKEN;
  const result = await noKey.reflect();
  assert.equal(result.failed, true);
  assert.equal(result.lines.length, 2);
});

test("一覧: 100 件を超えても、すべて読む", async () => {
  const org = Array.from({ length: 150 }, (_, i) => mine(`n${i}.4rtofl.org`));
  const context = setup({ dns: org.map(({ name }) => rec(name)), org });
  assert.deepEqual(await context.check(), { moved: false, failed: false, notices: [], pending: [] });
});

// ---- 反映の進行役（pami-cf）とつなぐ ----

function setupCf(options = {}) {
  const context = setup(options);
  const api = new FakeCloudflareApi();
  const reports = [];
  const order = [];
  const step = (name) => async () => (order.push(name), context.steps?.[name] ?? { moved: false, failed: false, lines: [] });
  const env = {
    CLOUDFLARE_API_TOKEN: "x",
    CLOUDFLARE_ACCOUNT_ID: "x",
    KEY_TO_PAMI: "p",
    KEY_TO_PAMI_CF_DATA: "d",
    KEY_TO_PAMI_CF_WORKERS: "w",
    KEY_TO_PAMI_DNS: "n",
    PAMI: guarded("p", { definitions: () => ({ sha: context.sha, files: Object.entries(context.main) }), report: async (result) => void reports.push(result) }),
    DATA: guarded("d", { reflect: step("data"), cleanup: step("data-cleanup") }),
    WORKERS: guarded("w", { reflect: step("workers"), cleanup: step("workers-cleanup"), placed: async () => ({}) }),
    DNS: guarded("n", {
      reflect: (sha) => (order.push("dns"), context.reflect(sha)),
      check: (sha) => (order.push("dns-check"), context.check(sha)),
    }),
  };
  api.tokens = [{ id: "t", name: "admin-token" }];
  const cf = createCf({ api: () => new CloudflareApi({ token: TOKENS.read, accountId: ACCOUNT_ID, fetchImpl: api.fetch }) });
  const run = async (type = "apply", attempts = 1) => {
    const message = { body: { type }, attempts, ack() { this.outcome = "ack"; }, retry(value) { this.outcome = value; } };
    await cf.queue({ messages: [message] }, env, { load: async () => ({}), save: async () => {} });
    return message.outcome;
  };
  return { ...context, context, env, run, reports, order };
}
const RETRY = { delaySeconds: 300 };

test("pami-cf: 反映の最後に DNS を直し、照合にも入れる。渡すのはコミットだけ", async () => {
  const cf = setupCf({ dns: [rec("a.4rtofl.org")], org: [{ name: "hand.4rtofl.org", type: "A", content: "192.0.2.50" }] });
  assert.equal(await cf.run(), "ack");
  assert.deepEqual(cf.order, ["data", "workers", "workers-cleanup", "data-cleanup", "dns", "dns-check"]);
  assert.ok(cf.reports[0].check.summary.includes("DNS A a.4rtofl.org を作る（済み）"));
  assert.equal(cf.reports[1].check.conclusion, "neutral");
  assert.ok(cf.reports[1].issue.includes("DNS A hand.4rtofl.org が、定義にない"));
  assert.equal(JSON.stringify(cf.reports).includes("192.0.2"), false);

  // 1時間ごとの照合では、書き換えない。
  cf.order.length = 0;
  cf.context.zones["4rtofl.org"].records.pop();
  const before = cf.writes().length;
  assert.equal(await cf.run("reconcile"), "ack");
  assert.deepEqual(cf.order, ["dns-check"]);
  assert.equal(cf.writes().length, before);
});

test("pami-cf: dns.json がなければ、pami-dns を呼ばない", async () => {
  const cf = setupCf();
  cf.context.main = cf.context.files(undefined);
  delete cf.env.DNS;
  assert.equal(await cf.run(), "ack");
  assert.equal(cf.order.includes("dns"), false);
  assert.equal(cf.reports.at(-1).check.conclusion, "success");
});

test("pami-cf: ほかの失敗があっても DNS は進める。DNS の失敗は、ほかを止めない", async () => {
  const cf = setupCf({ dns: [rec("a.4rtofl.org")] });
  cf.context.steps = { workers: { moved: false, failed: true, lines: ["- Worker foo を作る: 失敗した（x）"] } };
  assert.deepEqual(await cf.run(), RETRY);
  assert.deepEqual(cf.order, ["data", "workers", "dns"]);
  assert.deepEqual(cf.names("4rtofl.org"), ["A a.4rtofl.org"]);

  const broken = setupCf({ dns: [rec("a.4rtofl.org")] });
  broken.env.DNS = { reflect: async () => { throw new Error("呼べない"); }, check: async () => { throw new Error("呼べない"); } };
  assert.deepEqual(await broken.run(), RETRY);
  assert.deepEqual(broken.order, ["data", "workers", "workers-cleanup", "data-cleanup"]);
  assert.equal(broken.reports.at(-1).issue, undefined);
  assert.equal(await broken.run("apply", 3), "ack");
  assert.ok(broken.reports.at(-2).issue.includes("DNS のレコードを直す: 失敗した"));
  assert.ok(broken.reports.at(-1).issue.includes("DNS のレコードを照合できなかった"));
});

test("pami-cf: 読めないドメインがあれば照合をやり直し、最後の試みで知らせる", async () => {
  const cf = setupCf({ dns: [] });
  cf.context.hidden.add("gasho.app");
  assert.deepEqual(await cf.run("reconcile"), RETRY);
  assert.equal(cf.reports.length, 0);
  assert.equal(await cf.run("reconcile", 3), "ack");
  assert.ok(cf.reports[0].issue.includes("ドメイン gasho.app の DNS のレコードを、照合できなかった"));
});

test("pami-cf: 照合の途中で main が進んだら、結果を書かずに、次の合図に任せる", async () => {
  const cf = setupCf({ dns: [] });
  cf.env.DNS = guarded("n", { check: async () => ({ moved: true, failed: false, lines: [], notices: [], pending: [] }) });
  assert.equal(await cf.run("reconcile"), "ack");
  assert.equal(cf.reports.length, 0);
});
