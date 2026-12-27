import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReport } from "../lib/report.mjs";
import { box, defaultFiles } from "./helpers.mjs";

const files = (overrides) => new Map(Object.entries(defaultFiles(overrides)));

test("変更前を渡さなければ、定義ファイルの検査だけをする", () => {
  const report = checkReport({ head: files() });
  assert.equal(report.ok, true);
  assert.deepEqual(report.lines, ["### 定義ファイルの検査: 成功", ""]);
});

test("定義に誤りがあれば、失敗にして、誤りを並べる", () => {
  const report = checkReport({ head: files({ "mail/members/alice.json": box({ aliases: ["postmaster"] }) }), before: files() });
  assert.equal(report.ok, false);
  assert.ok(report.lines.some((line) => line.includes("予約されている")));
});

test("レベルと、承認が要るメンバーと、操作の一覧を出す", () => {
  const report = checkReport({
    head: files({ "mail/members/bob.json": box({ aliases: ["figma"] }) }),
    before: files(),
    changedPaths: ["mail/members/bob.json"],
    applicantId: 1,
  });
  assert.equal(report.ok, true);
  assert.equal(report.title, "レベル 1");
  assert.ok(report.lines.includes("承認が要るメンバー: bob"));
  assert.ok(report.lines.includes("| bob に届くエイリアス figma の追加 | mail/members/bob.json |"));
});

test("判定の規則は、変更後ではなく、main のものを使う", () => {
  // 申請者が、自分で規則をゆるめても、その Pull Request のレベルは変わらない。
  const loose = { default: 0, rules: [] };
  const report = checkReport({
    head: files({ "levels.json": loose }),
    before: files(),
    rules: files(),
    changedPaths: ["levels.json"],
    applicantId: 1,
  });
  assert.equal(report.judgement.level, 3);
});

test("main の定義が読めなければ、すべてレベル3にする", () => {
  const report = checkReport({
    head: files(),
    before: files(),
    rules: new Map(),
    changedPaths: ["mail/members/alice.json"],
    applicantId: 1,
  });
  assert.equal(report.judgement.level, 3);
});

test("世代番号を2つ増やすと、変更の検査で失敗する", () => {
  const report = checkReport({
    head: files({ "mail/members/alice.json": box({ password_generation: 2 }) }),
    before: files(),
    changedPaths: ["mail/members/alice.json"],
    applicantId: 1,
  });
  assert.equal(report.ok, false);
  assert.equal(report.title, "変更に誤りがある");
});

test("ふつうのファイルでないものは、誤りにする", () => {
  const head = files();
  head.set("mail/admin.json", null);
  assert.ok(checkReport({ head }).lines.some((line) => line.includes("ふつうのファイルではない")));
});
