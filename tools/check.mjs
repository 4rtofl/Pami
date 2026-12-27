#!/usr/bin/env node
// 定義ファイルを検査する。シークレットは使わない。
//
// 使い方:
//   node tools/check.mjs [--root <フォルダー>] [--base <変更前のフォルダー>]
//                        [--applicant-id <申請者の GitHub の ID>] [--changed <パスの一覧のファイル>]
//                        [--summary <書き出すファイル>]

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { judge } from "./lib/levels.mjs";
import { diffOperations } from "./lib/operations.mjs";
import { loadRepo } from "./lib/repo.mjs";

const { values } = parseArgs({
  options: {
    root: { type: "string", default: process.cwd() },
    base: { type: "string" },
    "applicant-id": { type: "string" },
    changed: { type: "string" },
    summary: { type: "string" },
  },
});

const lines = [];
const say = (line = "") => {
  console.log(line);
  lines.push(line);
};
const finish = (code) => {
  if (values.summary) appendFileSync(values.summary, lines.join("\n") + "\n");
  process.exit(code);
};

const head = loadRepo(values.root);
if (head.errors.length > 0) {
  say("### 定義ファイルの検査: 失敗");
  say();
  for (const error of head.errors) say(`- ${error}`);
  finish(1);
}
say("### 定義ファイルの検査: 成功");
say();

if (!values.base) finish(0);

// 変更前の定義。まだ定義がないリポジトリからの変更は、何もない状態からの変更として扱う。
let before = null;
let baseLevels = { default: 3, rules: [] };
let baseMembers = [];
if (existsSync(join(values.base, "members.json"))) {
  const base = loadRepo(values.base);
  if (base.errors.length === 0) {
    before = base.model;
    baseLevels = base.model.levels;
    baseMembers = base.model.members;
  } else {
    say("変更前の定義に誤りがあるので、何もない状態からの変更として扱う。");
    say();
  }
}

const { operations, errors } = diffOperations(before, head.model);
if (errors.length > 0) {
  say("### 変更の検査: 失敗");
  say();
  for (const error of errors) say(`- ${error}`);
  finish(1);
}

if (values.changed && values["applicant-id"]) {
  const paths = readFileSync(values.changed, "utf8").split("\n").filter((line) => line !== "");
  // 判定に使う規則とメンバーの一覧は、変更前（main）のもの。
  const judgement = judge(paths, Number(values["applicant-id"]), baseLevels, baseMembers);
  const approvers = [];
  if (judgement.level === 3) approvers.push("申請者以外の全員");
  if (judgement.level < 3 && judgement.owners.length > 0) approvers.push(...judgement.owners);
  if (judgement.level === 2 && judgement.owners.length === 0) approvers.push("申請者以外の誰か1人");
  say(`### この Pull Request のレベル: ${judgement.level}`);
  say();
  say(`承認が要るメンバー: ${approvers.length > 0 ? approvers.join("、") : "なし"}`);
  say();
  say("| ファイル | レベル |");
  say("|---|---|");
  for (const file of judgement.files) say(`| ${file.path} | ${file.level} |`);
  say();
}

say("### 操作の一覧");
say();
if (operations.length === 0) {
  say("定義ファイルの変更はない。");
} else {
  say("| 操作 | ファイル |");
  say("|---|---|");
  for (const operation of operations) say(`| ${operation.text} | ${operation.file} |`);
}
finish(0);
