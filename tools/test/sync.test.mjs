import assert from "node:assert/strict";
import { test } from "node:test";
import { desiredAccounts } from "../lib/desired.mjs";
import { loadRepo } from "../lib/files.mjs";
import { apply, describe, plan, randomPassword, syncMail } from "../lib/sync.mjs";
import { box, FakeClient, makeRepo } from "./helpers.mjs";

const DOMAIN = "example.test";

const desired = (files, nameMap) =>
  desiredAccounts(loadRepo(makeRepo(files)).model, { domain: DOMAIN, nameMap });

test("受信箱は admin とメンバーの数だけ要る", () => {
  const { accounts, errors } = desired();
  assert.deepEqual(errors, []);
  assert.deepEqual([...accounts.keys()].sort(), ["admin", "alice", "bob", "carol"].map((name) => `${name}@${DOMAIN}`));
});

test("エイリアスの届け先は、書いたファイルで決まる", () => {
  const { accounts } = desired({
    "mail/admin.json": box({ aliases: ["discord"] }),
    "mail/members/bob.json": box({ aliases: ["figma"] }),
  });
  assert.equal(accounts.get(`discord@${DOMAIN}`).forwardTo, `admin@${DOMAIN}`);
  assert.equal(accounts.get(`figma@${DOMAIN}`).forwardTo, `bob@${DOMAIN}`);
});

test("止めたエイリアスは、アカウントを作らない", () => {
  const { accounts } = desired({ "mail/admin.json": box({ stopped_aliases: ["discord"] }) });
  assert.equal(accounts.has(`discord@${DOMAIN}`), false);
});

test("対応表があれば、実際のアドレス名を使う", () => {
  const { accounts } = desired({ "mail/admin.json": box({ aliases: ["discord"] }) }, { discord: "x7k2" });
  assert.equal(accounts.has(`discord@${DOMAIN}`), false);
  assert.equal(accounts.get(`x7k2@${DOMAIN}`).label, "エイリアス discord（admin 宛て）");
});

test("対応表で予約した名前や受信箱の名前に向けても、メンバーのエイリアスは作らない", () => {
  const files = { "mail/members/bob.json": box({ aliases: ["figma", "notion"] }) };
  const { accounts, errors } = desired(files, { figma: "hostmaster", notion: "admin" });
  assert.equal(accounts.has(`hostmaster@${DOMAIN}`), false);
  assert.equal(accounts.get(`admin@${DOMAIN}`).kind, "inbox");
  assert.equal(errors.length, 2);
});

test("対応表で名前が重なったら、admin の定義が残る", () => {
  const files = {
    "mail/admin.json": box({ aliases: ["discord"] }),
    "mail/members/bob.json": box({ aliases: ["figma"] }),
  };
  const { accounts, errors } = desired(files, { figma: "discord" });
  assert.equal(accounts.get(`discord@${DOMAIN}`).forwardTo, `admin@${DOMAIN}`);
  assert.equal(errors.length, 1);
});

test("何もないサーバーには、受信箱を先に作り、エイリアスに転送を付ける", async () => {
  const client = new FakeClient();
  const want = desired({ "mail/admin.json": box({ aliases: ["discord"] }) }).accounts;
  const results = await apply(client, await plan(client, want, { domain: DOMAIN }));
  assert.ok(results.every((result) => result.outcome === "作った"));
  assert.equal(client.calls[client.calls.length - 2][1], `discord@${DOMAIN}`);
  assert.deepEqual(client.accounts.get(`discord@${DOMAIN}`).forwarding, { addresses: [`admin@${DOMAIN}`], keep: false });
  assert.equal(client.accounts.get(`admin@${DOMAIN}`).memo, "pami:inbox");
  assert.deepEqual(await plan(client, want, { domain: DOMAIN }), []);
});

test("受信箱に足された外への転送を見つけて、上書きする", async () => {
  const client = new FakeClient();
  const want = desired().accounts;
  await apply(client, await plan(client, want, { domain: DOMAIN }));
  client.accounts.get(`bob@${DOMAIN}`).forwarding = { addresses: ["someone@outside.test"], keep: true };

  const actions = await plan(client, want, { domain: DOMAIN });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].drift, true);
  assert.ok(!describe(actions[0]).includes("outside.test"), "出力に転送先を書かない");
  await apply(client, actions);
  assert.deepEqual(client.accounts.get(`bob@${DOMAIN}`).forwarding.addresses, []);
});

test("定義から消えたエイリアスは、--delete のときだけ消す", async () => {
  const client = new FakeClient();
  await apply(client, await plan(client, desired({ "mail/admin.json": box({ aliases: ["discord"] }) }).accounts, { domain: DOMAIN }));
  const want = desired().accounts;

  await apply(client, await plan(client, want, { domain: DOMAIN }));
  assert.equal(client.accounts.has(`discord@${DOMAIN}`), true);
  await apply(client, await plan(client, want, { domain: DOMAIN }), { allowDelete: true });
  assert.equal(client.accounts.has(`discord@${DOMAIN}`), false);
});

test("手で作られたアカウントと、定義から消えた受信箱は消さない", async () => {
  const forwarding = { addresses: [], keep: true };
  const client = new FakeClient({
    [`manual@${DOMAIN}`]: { memo: "", forwarding },
    [`dave@${DOMAIN}`]: { memo: "pami:inbox", forwarding },
  });
  const results = await apply(client, await plan(client, desired().accounts, { domain: DOMAIN }), { allowDelete: true });
  assert.equal(client.accounts.has(`manual@${DOMAIN}`), true);
  assert.equal(client.accounts.has(`dave@${DOMAIN}`), true);
  assert.deepEqual(
    results.filter((result) => result.outcome === "何もしなかった").map((result) => result.type).sort(),
    ["orphan-inbox", "unmanaged"],
  );
});

test("ほかのドメインのアカウントには触らない", async () => {
  const client = new FakeClient({ [`x@sub.${DOMAIN}`]: { memo: "pami:alias", forwarding: { addresses: [], keep: true } } });
  const actions = await plan(client, desired().accounts, { domain: DOMAIN });
  assert.ok(actions.every((action) => action.type === "create"));
});

test("1つ失敗しても、残りを続ける", async () => {
  const client = new FakeClient();
  const create = client.createAccount.bind(client);
  client.createAccount = async (input) => {
    if (input.address.startsWith("bob@")) throw new Error("失敗");
    return create(input);
  };
  const results = await apply(client, await plan(client, desired().accounts, { domain: DOMAIN }));
  assert.equal(results.filter((result) => result.outcome === "失敗した").length, 1);
  assert.equal(results.filter((result) => result.outcome === "作った").length, 3);
});

test("乱数のパスワードは、長くて、毎回違う", () => {
  const a = randomPassword();
  assert.match(a, /^[A-Za-z0-9_-]{44}$/);
  assert.notEqual(a, randomPassword());
});

test("まとめて反映すると、結果の行と、知らせることが返る", async () => {
  const forwarding = { addresses: [], keep: true };
  const client = new FakeClient({ [`manual@${DOMAIN}`]: { memo: "", forwarding } });
  const model = loadRepo(makeRepo()).model;
  const result = await syncMail({ model, client, domain: DOMAIN, mode: "apply", allowDelete: true });
  assert.equal(result.failed, false);
  assert.equal(result.lines.length, 5);
  assert.deepEqual(result.notices, ["- このリポジトリが作っていないアドレス: 何もしなかった"]);
  assert.ok(!result.lines.join("\n").includes("manual"), "出力に、実際のアドレス名を書かない");

  const plan2 = await syncMail({ model, client, domain: DOMAIN, mode: "plan" });
  assert.deepEqual(plan2.lines, ["- このリポジトリが作っていないアドレス: 手で作られたものなので、何もしない"]);
  assert.equal(client.calls.length, 4);
});

// DNS 専用の Worker の代わり。頼まれた内容を覚えておく。
function fakeDns(result = { lines: [], notices: [], failed: false }) {
  const requests = [];
  return { requests, sync: async (request) => (requests.push(structuredClone(request)), result) };
}
const subdomainFiles = (owner = "mail/members/alice.json") => ({
  "mail/subdomains.json": { subdomains: ["product-a"] },
  [owner]: box({ subdomain_aliases: { "product-a": ["support"] } }),
});
const modelOf = (files) => loadRepo(makeRepo(files)).model;

test("サブドメインのアドレスは、届け先の受信箱に転送する。対応表は「用途@サブドメイン」で引く", () => {
  const { accounts, errors } = desired(subdomainFiles());
  assert.deepEqual(errors, []);
  const account = accounts.get(`support@product-a.${DOMAIN}`);
  assert.equal(account.forwardTo, `alice@${DOMAIN}`);
  assert.equal(account.label, "アドレス support（product-a、alice 宛て）");
  const mapped = desired(subdomainFiles(), { "support@product-a": "x9" }).accounts;
  assert.ok(mapped.has(`x9@product-a.${DOMAIN}`));
  // 同じ用途の名前でも、サブドメインが違えば、別のアドレスになる。
  assert.equal(desired(subdomainFiles(), { support: "y1" }).accounts.has(`y1@product-a.${DOMAIN}`), false);
});

test("サブドメイン: サブドメイン、DKIM、DNS、アドレスの順に作る", async () => {
  const client = new FakeClient();
  const dns = fakeDns({ lines: ["- サブドメイン product-a の MX: 作った"], notices: [], failed: false });
  const result = await syncMail({ model: modelOf(subdomainFiles()), client, dns, domain: DOMAIN, mode: "apply" });
  assert.equal(result.failed, false);
  const order = client.calls.map(([type]) => type);
  assert.ok(order.indexOf("subdomain") < order.indexOf("dkim"));
  assert.ok(order.indexOf("dkim") < order.lastIndexOf("create"));
  assert.equal(client.subdomains.get(`product-a.${DOMAIN}`), "pami:mail");
  assert.deepEqual(client.accounts.get(`support@product-a.${DOMAIN}`).forwarding, { addresses: [`alice@${DOMAIN}`], keep: false });
  // DNS には、サブドメインの名前と DKIM の値だけを頼む。MX と SPF の値は、頼む側が決めない。
  assert.deepEqual(Object.keys(dns.requests[0]).sort(), ["apexDkim", "dryRun", "remove", "subdomains"]);
  assert.deepEqual(dns.requests[0].subdomains, [{ name: "product-a", dkim: client.dkimRecord(`product-a.${DOMAIN}`) }]);
  assert.equal(dns.requests[0].dryRun, false);
  assert.ok(result.lines.includes("- サブドメイン product-a の MX: 作った"));
  assert.ok(!result.lines.join("\n").includes("@"));

  // もう一度反映しても、何も変わらない。
  client.calls.length = 0;
  const again = await syncMail({ model: modelOf(subdomainFiles()), client, dns: fakeDns(), domain: DOMAIN, mode: "apply" });
  assert.deepEqual(client.calls, []);
  assert.deepEqual(again.lines, ["- 定義と同じなので、直すことはない"]);
});

test("サブドメイン: 計画だけのときは、何も書き換えない", async () => {
  const client = new FakeClient();
  const dns = fakeDns();
  const result = await syncMail({ model: modelOf(subdomainFiles()), client, dns, domain: DOMAIN, mode: "plan" });
  assert.deepEqual(client.calls, []);
  assert.equal(dns.requests[0].dryRun, true);
  assert.ok(result.lines.includes("- サブドメイン product-a: 作る"));
  assert.ok(result.lines.includes("- アドレス support（product-a、alice 宛て）: 作る"));
});

test("サブドメイン: 作れなかったら、そのアドレスは作らない。ほかは続ける", async () => {
  const client = new FakeClient();
  client.broken.add("サブドメインの作成");
  const result = await syncMail({ model: modelOf(subdomainFiles()), client, dns: fakeDns(), domain: DOMAIN, mode: "apply" });
  assert.equal(result.failed, true);
  assert.equal(client.accounts.has(`support@product-a.${DOMAIN}`), false);
  assert.equal(client.accounts.has(`alice@${DOMAIN}`), true);
  assert.ok(result.lines.includes("- アドレス support（product-a、alice 宛て）: サブドメインがまだないので、作らなかった"));
});

test("サブドメイン: DKIM を読めなくても、DNS の今のレコードを消させない", async () => {
  const client = new FakeClient({}, { [`product-a.${DOMAIN}`]: "pami:mail" });
  client.broken.add("DKIM の取得");
  const dns = fakeDns();
  const result = await syncMail({ model: modelOf(subdomainFiles()), client, dns, domain: DOMAIN, mode: "apply", allowDelete: true });
  assert.equal(result.failed, true);
  assert.deepEqual(dns.requests[0].subdomains, [{ name: "product-a", dkim: null }]);
});

test("サブドメイン: DNS の失敗と知らせは、結果に入る", async () => {
  const dns = fakeDns({ lines: ["- サブドメイン product-a の MX: 失敗した"], notices: ["- サブドメイン product-a の MX: 失敗した"], failed: true });
  const result = await syncMail({ model: modelOf(subdomainFiles()), client: new FakeClient(), dns, domain: DOMAIN, mode: "apply" });
  assert.equal(result.failed, true);
  assert.equal(result.notices.length, 1);
  const broken = { sync: async () => { throw new Error("DNS 専用の Worker を呼べなかった"); } };
  const thrown = await syncMail({ model: modelOf(subdomainFiles()), client: new FakeClient(), dns: broken, domain: DOMAIN, mode: "apply" });
  assert.equal(thrown.failed, true);
  // DNS が失敗しても、エックスサーバーの側は進める。
  assert.ok(thrown.lines.includes("- アドレス support（product-a、alice 宛て）: 作った"));
});

test("サブドメイン: 定義から消えたら、アドレス、サブドメインの順に消す。照合では消さない", async () => {
  const setup = async () => {
    const client = new FakeClient();
    await syncMail({ model: modelOf(subdomainFiles()), client, dns: fakeDns(), domain: DOMAIN, mode: "apply" });
    client.calls.length = 0;
    return client;
  };
  const kept = await setup();
  const dns = fakeDns();
  const reconcile = await syncMail({ model: modelOf(), client: kept, dns, domain: DOMAIN, mode: "apply", allowDelete: false });
  assert.equal(kept.subdomains.has(`product-a.${DOMAIN}`), true);
  assert.equal(kept.accounts.has(`support@product-a.${DOMAIN}`), true);
  assert.equal(dns.requests[0].remove, false);
  assert.ok(reconcile.lines.includes("- 定義から消えたサブドメイン product-a: 消さずに残した"));

  const removed = await setup();
  const result = await syncMail({ model: modelOf(), client: removed, dns: fakeDns(), domain: DOMAIN, mode: "apply", allowDelete: true });
  assert.deepEqual(removed.calls, [["delete", `support@product-a.${DOMAIN}`], ["delete-subdomain", `product-a.${DOMAIN}`]]);
  assert.equal(result.failed, false);
});

test("サブドメイン: 手で作られたサブドメインと、アドレスが残るサブドメインは消さない", async () => {
  const client = new FakeClient(
    { [`info@shop.${DOMAIN}`]: { memo: "", forwarding: { addresses: [], keep: true } }, [`old@gone.${DOMAIN}`]: { memo: "", forwarding: { addresses: [], keep: true } } },
    { [`shop.${DOMAIN}`]: "", [`gone.${DOMAIN}`]: "pami:mail" },
  );
  const result = await syncMail({ model: modelOf(), client, dns: fakeDns(), domain: DOMAIN, mode: "apply", allowDelete: true });
  assert.deepEqual([...client.subdomains.keys()].sort(), [`gone.${DOMAIN}`, `shop.${DOMAIN}`]);
  assert.ok(result.lines.includes("- 定義から消えたサブドメイン gone: アドレスが残っているので、消さなかった"));
  // 手で作られたアドレスは、サブドメインの下にあっても消さない。
  assert.equal(client.accounts.has(`info@shop.${DOMAIN}`), true);
  assert.equal(client.accounts.has(`old@gone.${DOMAIN}`), true);
});

test("DNS 専用の Worker がつながっていなければ、DNS には触らない", async () => {
  const result = await syncMail({ model: modelOf(subdomainFiles()), client: new FakeClient(), domain: DOMAIN, mode: "apply" });
  assert.equal(result.failed, false);
  assert.ok(result.lines.includes("- DNS: ここからは触らない。DNS 専用の Worker が直す"));
});
