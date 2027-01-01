import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDefinitions } from "../lib/repo.mjs";
import { cloudflareFiles, defaultFiles } from "./helpers.mjs";

const load = (projects, options, more = {}) =>
  loadDefinitions(new Map(Object.entries(defaultFiles({ ...cloudflareFiles(projects, options), ...more }))));
const FULL = {
  d1: ["foo-db"],
  lends: { "d1/foo-db": ["bar"], "workers/foo": ["bar"] },
  owners: ["alice", "bob"],
  queues: ["foo-jobs"],
  r2: ["foo-files"],
  removed: { kv: ["foo-cache"] },
  repository: { id: 123456789, name: "4rtofl/foo" },
  tokens: { files: { access: "write", bucket: "foo-files", generation: 1, secret: "R2_TOKEN", worker: "foo" } },
  vectorize: { "foo-index": { dimensions: 768, metric: "cosine" } },
  workers: { foo: { build: { config: "wrangler.jsonc", root: "/" }, secrets: { DISCORD_BOT_TOKEN: 1 }, view: { alice: 1 } } },
};
const BAR = { owners: "all" };

// foo.json の一部を置き換えて、期待する誤りが出ることを確かめる。
function fails(change, pattern, options) {
  const { errors } = load({ foo: { ...FULL, ...change }, bar: BAR }, options);
  assert.ok(errors.some((error) => pattern.test(error)), `${JSON.stringify(change)}: ${errors.join(" / ") || "誤りなし"}`);
}

test("cloudflare/ がなければ、null になる", () => {
  const { errors, model } = loadDefinitions(new Map(Object.entries(defaultFiles())));
  assert.deepEqual(errors, []);
  assert.equal(model.cloudflare, null);
});

test("仕様書の例を読める", () => {
  const { errors, model } = load({ foo: FULL, bar: BAR }, { hostnames: { "foo.4rtofl.org": "foo" }, routes: { "x.4rtofl.org/a/*": "foo" } });
  assert.deepEqual(errors, []);
  assert.deepEqual(model.cloudflare.projects.foo.removed.kv, ["foo-cache"]);
  assert.deepEqual(model.cloudflare.projects.bar.workers, {});
});

test("account.json と hostnames.json は、必ず置く", () => {
  const { errors } = loadDefinitions(new Map(Object.entries(defaultFiles({ "cloudflare/projects/bar.json": BAR }))));
  assert.equal(errors.filter((error) => error.includes("ファイルがない")).length, 2);
});

test("決まっていないファイルと、使えないプロジェクトの名前", () => {
  assert.ok(load({}, {}, { "cloudflare/other.json": {} }).errors[0].includes("決まっていないファイル"));
  assert.ok(load({}, {}, { "cloudflare/projects/a/b.json": {} }).errors[0].includes("決まっていないファイル"));
  assert.ok(load({ Foo: BAR }).errors[0].includes("使えない"));
  assert.ok(load({ ["a".repeat(33)]: BAR }).errors[0].includes("使えない"));
  assert.ok(load({ pamiko: BAR }).errors[0].includes("取ってある"));
});

test("持ち主: メンバーの名前の配列か all", () => {
  for (const owners of [[], ["mallory"], ["bob", "alice"], ["alice", "alice"], "alice", null, { a: 1 }]) fails({ owners }, /owners/);
  assert.ok(load({ foo: { d1: [] } }).errors[0].includes("owners"));
});

test("決まっていない項目と、使えない名前", () => {
  fails({ hyperdrive: [] }, /決まっていない/);
  fails({ d1: ["foo_db"] }, /使えない/);
  fails({ d1: ["foo-b", "foo-a"] }, /名前の順/);
  fails({ removed: { pages: [] } }, /決まっていない/);
  fails({ vectorize: { "foo-index": { dimensions: 5000, metric: "cosine" } } }, /dimensions/);
  fails({ vectorize: { "foo-index": { dimensions: 5, metric: "manhattan" } } }, /metric/);
  fails({ repository: { id: 1, name: "someone/foo" } }, /repository/);
});

test("ビルド: リポジトリが要る。コマンドに入る値は、使える文字を絞る", () => {
  fails({ repository: undefined }, /repository が要る/);
  const build = (change) => ({ workers: { foo: { build: { config: "wrangler.jsonc", root: "/", ...change } } }, tokens: {} });
  for (const config of ["a.jsonc; rm -rf /", "$(id).jsonc", "../wrangler.jsonc", "-x.jsonc", "/wrangler.jsonc", "a b.jsonc", "wrangler.txt", 1]) {
    fails(build({ config }), /config/);
  }
  for (const root of ["worker", "/../x", "/a;b", "//", "/a/", 1]) fails(build({ root }), /root/);
  // Worker ごとのトークンは、作らない。
  fails(build({ token: 1 }), /build/);
  assert.deepEqual(load({ foo: { ...FULL, ...build({ config: "a/wrangler.toml", root: "/apps/web.site" }) }, bar: BAR }).errors, []);
});

test("シークレットと閲覧用のトークン", () => {
  fails({ workers: { foo: { secrets: { lower: 1 } } } }, /使えない/);
  fails({ workers: { foo: { secrets: { KEY: 0 } } } }, /世代番号/);
  fails({ workers: { foo: { view: { mallory: 1 } } } }, /members\.json にない/);
});

test("R2 用のトークン: バケットと Worker は、同じプロジェクトのもの。シークレットの名前は重ならない", () => {
  const token = (change) => ({ tokens: { files: { ...FULL.tokens.files, ...change } } });
  fails(token({ bucket: "bar-files" }), /bucket/);
  fails(token({ worker: "bar" }), /worker/);
  fails(token({ access: "admin" }), /access/);
  fails(token({ secret: "DISCORD_BOT_TOKEN" }), /重なっている/);
  fails({ tokens: { a: FULL.tokens.files, b: { ...FULL.tokens.files, secret: "R2_TOKEN_ID" } } }, /重なっている/);
});

test("使わせるリソース", () => {
  fails({ lends: { "d1/other": ["bar"] } }, /このプロジェクトのリソース/);
  fails({ lends: { "pages/foo": ["bar"] } }, /このプロジェクトのリソース/);
  fails({ lends: { "d1/foo-db": ["nobody"] } }, /がない/);
  fails({ lends: { "d1/foo-db": ["foo"] } }, /自分のプロジェクト/);
  fails({ lends: { "d1/foo-db": [] } }, /空/);
});

test("同じ種類の名前は、プロジェクトをまたいで重ならない。消すリソースとも重ならない", () => {
  const two = (bar) => load({ foo: FULL, bar: { owners: "all", ...bar } }).errors;
  assert.ok(two({ d1: ["foo-db"] })[0].includes("重なっている"));
  assert.ok(two({ removed: { d1: ["foo-db"] } })[0].includes("重なっている"));
  assert.ok(two({ kv: ["foo-cache"] })[0].includes("重なっている"));
  assert.deepEqual(two({ kv: ["foo-db"] }), []);
});

test("数の上限: 既定の値、プロジェクトごとの値、守るプロジェクト", () => {
  const many = { owners: "all", d1: ["foo-1", "foo-2", "foo-3", "foo-4"] };
  assert.ok(load({ foo: many }).errors[0].includes("上限"));
  assert.deepEqual(load({ foo: many }, { account: { project_limits: { foo: { d1: 4 } } } }).errors, []);
  assert.deepEqual(load({ foo: many }, { account: { protected: ["foo"] } }).errors, []);
  assert.ok(load({ foo: { owners: "all", kv: many.d1 } }, { account: { project_limits: { foo: { d1: 4 } } } }).errors[0].includes("上限"));
});

test("守るプロジェクト: 反映されない項目は書けない。ホスト名も書けない", () => {
  const options = { account: { protected: ["pami"] } };
  const errors = (workers, more) => load({ pami: { owners: "all", workers } }, { ...options, ...more }).errors;
  assert.deepEqual(errors({ pami: { secrets: { KEY: 1 } } }), []);
  assert.ok(errors({ pami: { secrets: { KEY: 2 } } })[0].includes("守るプロジェクト"));
  assert.ok(errors({ pami: { view: { alice: 1 } } })[0].includes("守るプロジェクト"));
  assert.ok(errors({ pami: {} }, { hostnames: { "x.4rtofl.org": "pami" } })[0].includes("守るプロジェクト"));
});

test("アカウントの決まり", () => {
  const error = (account) => load({ foo: BAR }, { account }).errors.join(" / ");
  assert.match(error({ known_tokens: ["pami:x"] }), /known_tokens/);
  assert.match(error({ limits: { d1: 1 } }), /limits/);
  assert.match(error({ max_deletions: -1 }), /max_deletions/);
  for (const name of ["", " ", 1, null]) assert.match(error({ build_token: name }), /build_token/);
  assert.match(error({ protected: ["nobody"] }), /がない/);
  assert.match(error({ project_limits: { nobody: {} } }), /がない/);
  assert.match(error({ project_limits: { foo: { pages: 1 } } }), /決まっていない/);
  assert.match(error({ zones: ["*.org"] }), /zones/);
});

test("build_token: build を書いた Worker があるときだけ、要る", () => {
  const without = { account: { build_token: undefined } };
  assert.deepEqual(load({ foo: BAR }, without).errors, []);
  assert.match(load({ foo: FULL, bar: BAR }, without).errors.join(" / "), /build_token が要る/);
});

test("ホスト名とルート", () => {
  const error = (options, more) => load({ foo: FULL, bar: BAR }, options, more).errors.join(" / ");
  assert.match(error({ hostnames: { "foo.example.com": "foo" } }), /使えるドメイン/);
  assert.match(error({ hostnames: { "evil4rtofl.org": "foo" } }), /使えるドメイン/);
  assert.match(error({ hostnames: { "foo.4rtofl.org": "nobody" } }), /定義にない/);
  // 消す Worker には付けられない。Worker を消すと、付いているホスト名も一緒に消えるためである。
  const removed = { foo: { owners: ["alice"], workers: {}, removed: { workers: ["foo"] } } };
  for (const options of [{ hostnames: { "foo.4rtofl.org": "foo" } }, { routes: { "foo.4rtofl.org/*": "foo" } }]) {
    assert.match(load(removed, options).errors.join(" / "), /Worker「foo」は、定義にない/);
  }
  assert.match(error({ hostnames: { "autoconfig.4rtofl.org": "foo" } }), /メール/);
  assert.match(error({ routes: { "autodiscover.4rtofl.org/*": "foo" } }), /メール/);
  assert.match(error({ hostnames: { "mail1.4rtofl.org": "foo" } }, { "mail/subdomains.json": { subdomains: ["mail1"] } }), /メール/);
  for (const pattern of ["*.4rtofl.org/*", "https://a.4rtofl.org/*", "a.4rtofl.org", "a.4rtofl.org/*/b", "*/x"]) {
    assert.match(error({ routes: { [pattern]: "foo" } }), /使えない/, pattern);
  }
  assert.equal(error({ routes: { "a.4rtofl.org/": "foo", "gasho.app/x/*": "foo" } }), "");
});
