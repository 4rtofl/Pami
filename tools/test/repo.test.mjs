import assert from "node:assert/strict";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseCanonical } from "../lib/canonical.mjs";
import { loadRepo } from "../lib/files.mjs";
import { box, makeRepo } from "./helpers.mjs";

const errorsOf = (files) => loadRepo(makeRepo(files)).errors;
const has = (errors, text) => errors.some((error) => error.includes(text));

test("既定の定義は検査に通る", () => {
  assert.deepEqual(errorsOf(), []);
});

test("同じキーを2回書くと、整形の検査で見つかる", () => {
  const result = parseCanonical('{\n  "a": 1,\n  "a": 2\n}\n');
  assert.ok(result.error);
});

test("整形が違うファイルは誤り", () => {
  const errors = errorsOf({ "mail/subdomains.json": '{"subdomains":[]}' });
  assert.ok(has(errors, "整形が決まりと違う"));
});

test("メール以外の用途で使っている名前は、サブドメインにできない", () => {
  for (const name of ["autoconfig", "autodiscover"]) {
    const errors = errorsOf({ "mail/subdomains.json": { subdomains: [name] } });
    assert.ok(has(errors, `サブドメイン「${name}」は、メール以外の用途で使っている`));
  }
});

test("決まっていない項目は誤り", () => {
  const errors = errorsOf({ "mail/members/alice.json": { ...box(), to: "admin" } });
  assert.ok(has(errors, "項目は"));
});

test("メンバーのファイルに、予約した名前は書けない", () => {
  const errors = errorsOf({ "mail/members/alice.json": box({ aliases: ["postmaster"] }) });
  assert.ok(has(errors, "予約されている"));
});

test("admin のファイルには、予約した名前を書ける", () => {
  assert.deepEqual(errorsOf({ "mail/admin.json": box({ aliases: ["postmaster"] }) }), []);
});

test("名前が重なると誤り", () => {
  const errors = errorsOf({
    "mail/admin.json": box({ aliases: ["discord"] }),
    "mail/members/alice.json": box({ aliases: ["discord"] }),
  });
  assert.ok(has(errors, "重なっている"));
});

test("止めたエイリアスの名前も、ほかで使えない", () => {
  const errors = errorsOf({
    "mail/admin.json": box({ stopped_aliases: ["discord"] }),
    "mail/members/alice.json": box({ aliases: ["discord"] }),
  });
  assert.ok(has(errors, "重なっている"));
});

test("受信箱の名前は、エイリアスに使えない", () => {
  assert.ok(has(errorsOf({ "mail/members/alice.json": box({ aliases: ["bob"] }) }), "重なっている"));
  assert.ok(has(errorsOf({ "mail/admin.json": box({ aliases: ["admin"] }) }), "重なっている"));
});

test("名前の順に並んでいない配列は誤り", () => {
  const errors = errorsOf({ "mail/members/alice.json": box({ aliases: ["b", "a"] }) });
  assert.ok(has(errors, "名前の順"));
});

test("大文字や記号を含む名前は誤り", () => {
  assert.ok(has(errorsOf({ "mail/members/alice.json": box({ aliases: ["Figma"] }) }), "使えない"));
  assert.ok(has(errorsOf({ "mail/members/alice.json": box({ aliases: ["a+b"] }) }), "使えない"));
});

test("決まっていないファイルは誤り", () => {
  const errors = errorsOf({ "mail/members/mallory.json": box(), "mail/extra.json": {} });
  assert.ok(has(errors, "mail/members/mallory.json: 決まっていないファイル"));
  assert.ok(has(errors, "mail/extra.json: 決まっていないファイル"));
});

test("メンバーのファイルがないと誤り", () => {
  assert.ok(has(errorsOf({ "mail/members/bob.json": null }), "ファイルがない"));
});

test("シンボリックリンクは読まない", () => {
  const root = makeRepo({ "mail/members/bob.json": null });
  symlinkSync(join(root, "mail/admin.json"), join(root, "mail/members/bob.json"));
  assert.ok(has(loadRepo(root).errors, "ふつうのファイルではない"));
});

test("失効のファイルは、admin とメンバー全員の項目が要る", () => {
  const errors = errorsOf({ "mail/revocations.json": { admin: 0, alice: 0 } });
  assert.ok(has(errors, "項目は"));
});

test("サブドメインを書ける", () => {
  assert.deepEqual(errorsOf({ "mail/subdomains.json": { subdomains: ["product-a"] } }), []);
});

test("サブドメインのアドレスは、一覧にあるサブドメインにだけ書ける", () => {
  const files = {
    "mail/subdomains.json": { subdomains: ["product-a"] },
    "mail/members/alice.json": box({ subdomain_aliases: { "product-b": ["support"] } }),
  };
  assert.ok(has(errorsOf(files), "mail/subdomains.json にない"));
});

test("サブドメインの中でも、予約した名前と重なりを検査する", () => {
  const files = {
    "mail/subdomains.json": { subdomains: ["product-a"] },
    "mail/admin.json": box({ subdomain_aliases: { "product-a": ["support"] } }),
    "mail/members/alice.json": box({ subdomain_aliases: { "product-a": ["hostmaster", "support"] } }),
  };
  const errors = errorsOf(files);
  assert.ok(has(errors, "予約されている"));
  assert.ok(has(errors, "重なっている"));
});

test("メンバーの一覧の誤りを見つける", () => {
  assert.ok(has(errorsOf({ "members.json": { members: [{ github_id: 1, name: "admin" }] } }), "予約されている"));
  assert.ok(
    has(errorsOf({ "members.json": { members: [{ github_id: 1, name: "b" }, { github_id: 1, name: "c" }] } }), "同じ github_id"),
  );
});

test("レベル1の規則には {member} が要る", () => {
  const levels = { default: 3, rules: [{ level: 1, path: "mail/members/*.json" }] };
  assert.ok(has(errorsOf({ "levels.json": levels }), "{member} が要る"));
});

test("手で書いた JSON が読めないと誤り", () => {
  const root = makeRepo();
  writeFileSync(join(root, "mail/admin.json"), "{");
  assert.ok(has(loadRepo(root).errors, "JSON として読めない"));
});

test("levels.json: owners の規則には、変数を書けない。知らないレベルは誤り", () => {
  const levels = (rule) => errorsOf({ "levels.json": { default: 3, rules: [rule] } });
  assert.deepEqual(levels({ level: "owners", path: "cloudflare/projects/*.json" }), []);
  assert.ok(has(levels({ level: "owners", path: "cloudflare/{member}.json" }), "変数を書けない"));
  assert.ok(has(levels({ level: "owner", path: "cloudflare/projects/*.json" }), "level が"));
});
