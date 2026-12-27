#!/usr/bin/env node
// 定義を、エックスサーバーのメールアカウントに反映する。
//
// 使い方:
//   node tools/mail-sync.mjs plan              直すことの一覧を出す。書き換えない
//   node tools/mail-sync.mjs apply [--delete]  一覧のとおりに直す。--delete を付けたときだけ、エイリアスを消す
//   どちらも --report <ファイル> を付けると、知らせることがあるときに、その内容を書き出す
//
// 環境変数:
//   XSERVER_API_KEY       エックスサーバーの API キー
//   XSERVER_SERVER_NAME   エックスサーバーのサーバー名
//   MAIL_ADDRESS_NAMES    用途の名前から実際のアドレス名への対応表（JSON。なくてもよい）
//
// 出力には、用途の名前だけを書く。実際のアドレス名と転送先は書かない。

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { MAIL_DOMAIN } from "./lib/config.mjs";
import { desiredAccounts } from "./lib/desired.mjs";
import { loadRepo } from "./lib/repo.mjs";
import { apply, describe, plan } from "./lib/sync.mjs";
import { XserverClient } from "./lib/xserver.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    delete: { type: "boolean", default: false },
    report: { type: "string" },
  },
});
const command = positionals[0];
if (command !== "plan" && command !== "apply") {
  console.error("使い方: node tools/mail-sync.mjs plan | apply [--delete] [--report <ファイル>]");
  process.exit(2);
}

const repo = loadRepo(process.cwd());
if (repo.errors.length > 0) {
  console.error("定義ファイルに誤りがあるので、反映しない。");
  for (const error of repo.errors) console.error(`- ${error}`);
  process.exit(1);
}

let nameMap = {};
if (process.env.MAIL_ADDRESS_NAMES) {
  try {
    nameMap = JSON.parse(process.env.MAIL_ADDRESS_NAMES);
  } catch {
    console.error("MAIL_ADDRESS_NAMES が JSON として読めない。");
    process.exit(1);
  }
}

const desired = desiredAccounts(repo.model, { domain: MAIL_DOMAIN, nameMap });
const client = new XserverClient({
  apiKey: process.env.XSERVER_API_KEY,
  serverName: process.env.XSERVER_SERVER_NAME,
});

const notices = desired.errors.map((error) => `- ${error}`);
let failed = false;
try {
  const actions = await plan(client, desired.accounts, { domain: MAIL_DOMAIN });
  const results = command === "apply" ? await apply(client, actions, { allowDelete: values.delete }) : actions;

  console.log(command === "apply" ? "反映の結果:" : "直すことの一覧:");
  if (results.length === 0) console.log("- 定義と同じなので、直すことはない");
  for (const result of results) {
    console.log(`- ${describe(result)}`);
    if (result.outcome === "失敗した") failed = true;
    if (result.drift || result.type === "unmanaged" || result.type === "orphan-inbox" || result.outcome === "失敗した") {
      notices.push(`- ${describe(result)}`);
    }
  }
} catch (error) {
  console.error(error.message);
  notices.push(`- ${error.message}`);
  failed = true;
}

for (const error of desired.errors) console.log(`- ${error}`);
if (values.report && notices.length > 0) {
  writeFileSync(
    values.report,
    [
      "メールの照合で、知らせることが見つかりました。",
      "",
      ...notices,
      "",
      "ここには、用途の名前だけを書いています。実際のアドレスと転送先は、エックスサーバーの管理画面で確かめてください。",
      "",
    ].join("\n"),
  );
}
process.exit(failed ? 1 : 0);
