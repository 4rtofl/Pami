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
  assert.match(a, /^[A-Za-z0-9_-]{48}$/);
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
