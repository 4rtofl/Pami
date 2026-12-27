import assert from "node:assert/strict";
import { test } from "node:test";
import { diffOperations } from "../lib/operations.mjs";
import { loadRepo } from "../lib/files.mjs";
import { box, makeRepo } from "./helpers.mjs";

const model = (files) => loadRepo(makeRepo(files), { allowSubdomains: true }).model;
const texts = (before, after) => diffOperations(before, after).operations.map((operation) => operation.text);

test("変更がなければ、操作はない", () => {
  assert.deepEqual(texts(model(), model()), []);
});

test("何もない状態からでも、初めの定義は操作にならない", () => {
  const result = diffOperations(null, model());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(
    result.operations.map((operation) => operation.text),
    ["メンバー alice の追加", "メンバー bob の追加", "メンバー carol の追加"],
  );
});

test("エイリアスの追加、停止、再開、削除を見分ける", () => {
  const a = model();
  const b = model({ "mail/admin.json": box({ aliases: ["discord"] }) });
  const c = model({ "mail/admin.json": box({ stopped_aliases: ["discord"] }) });
  assert.deepEqual(texts(a, b), ["admin に届くエイリアス discord の追加"]);
  assert.deepEqual(texts(b, c), ["admin に届くエイリアス discord の受信を停止"]);
  assert.deepEqual(texts(c, b), ["admin に届くエイリアス discord の受信を再開"]);
  assert.deepEqual(texts(c, a), ["止めてあったエイリアス discord の削除"]);
  assert.deepEqual(texts(b, a), ["admin に届くエイリアス discord の削除"]);
});

test("届け先を移すと、削除と追加の2つになる", () => {
  const a = model({ "mail/members/bob.json": box({ aliases: ["figma"] }) });
  const b = model({ "mail/members/alice.json": box({ aliases: ["figma"] }) });
  assert.deepEqual(texts(a, b), ["alice に届くエイリアス figma の追加", "bob に届くエイリアス figma の削除"]);
});

test("世代番号を1つ増やすと、パスワードの操作になる", () => {
  const a = model();
  assert.deepEqual(texts(a, model({ "mail/members/alice.json": box({ password_generation: 1 }) })), [
    "alice の受信箱のパスワードの変更",
  ]);
  assert.deepEqual(texts(a, model({ "mail/admin.json": box({ password_generation: 1 }) })), [
    "admin の受信箱のパスワードの発行",
  ]);
  assert.deepEqual(texts(a, model({ "mail/revocations.json": { admin: 0, alice: 0, bob: 1, carol: 0 } })), [
    "bob の受信箱のパスワードの失効",
  ]);
});

test("世代番号を減らしたり、2つ以上増やしたりすると誤り", () => {
  const a = model({ "mail/members/alice.json": box({ password_generation: 2 }) });
  assert.equal(diffOperations(a, model({ "mail/members/alice.json": box({ password_generation: 1 }) })).errors.length, 1);
  assert.equal(diffOperations(a, model({ "mail/members/alice.json": box({ password_generation: 4 }) })).errors.length, 1);
  const b = model({ "mail/revocations.json": { admin: 2, alice: 0, bob: 0, carol: 0 } });
  assert.equal(diffOperations(model(), b).errors.length, 1);
});

test("サブドメインとそのアドレスの操作", () => {
  const a = model();
  const b = model({
    "mail/subdomains.json": { subdomains: ["product-a"] },
    "mail/members/alice.json": box({ subdomain_aliases: { "product-a": ["support"] } }),
  });
  assert.deepEqual(texts(a, b), ["alice に届くアドレス support（product-a）の追加", "サブドメイン product-a の追加"]);
});
