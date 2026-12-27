#!/usr/bin/env node
// 定義ファイルを、手元で検査する。シークレットは使わない。
// Pull Request の検査は、同じ部品（lib/report.mjs）を使って、Worker が行う。
//
// 使い方:
//   node tools/check.mjs [--root <フォルダー>] [--base <変更前のフォルダー>]
//                        [--applicant-id <申請者の GitHub の ID>] [--changed <パスの一覧のファイル>]

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { readDefinitionFiles } from "./lib/files.mjs";
import { checkReport } from "./lib/report.mjs";

const { values } = parseArgs({
  options: {
    root: { type: "string", default: process.cwd() },
    base: { type: "string" },
    "applicant-id": { type: "string" },
    changed: { type: "string" },
  },
});

const report = checkReport({
  head: readDefinitionFiles(values.root),
  before: values.base ? readDefinitionFiles(values.base) : undefined,
  changedPaths: values.changed
    ? readFileSync(values.changed, "utf8").split("\n").filter((line) => line !== "")
    : undefined,
  applicantId: values["applicant-id"],
});
console.log(report.lines.join("\n"));
process.exit(report.ok ? 0 : 1);
