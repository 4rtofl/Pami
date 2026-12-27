#!/usr/bin/env node
// 定義を、手元からエックスサーバーのメールアカウントに反映する。
// ふだんの反映は、同じ部品（lib/sync.mjs）を使って、Worker が行う。これは、試すときと、立ち上げのときのためのもの。
//
// 使い方:
//   node tools/mail-sync.mjs plan              直すことの一覧を出す。書き換えない
//   node tools/mail-sync.mjs apply [--delete]  一覧のとおりに直す。--delete を付けたときだけ、エイリアスを消す
//
// 環境変数:
//   XSERVER_API_KEY       エックスサーバーの API キー
//   XSERVER_SERVER_NAME   エックスサーバーのサーバー名
//   MAIL_ADDRESS_NAMES    用途の名前から実際のアドレス名への対応表（JSON。なくてもよい）
//
// 出力には、用途の名前だけを書く。実際のアドレス名と転送先は書かない。

import { parseArgs } from "node:util";
import { MAIL_DOMAIN } from "./lib/config.mjs";
import { loadRepo } from "./lib/files.mjs";
import { syncMail } from "./lib/sync.mjs";
import { XserverClient } from "./lib/xserver.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { delete: { type: "boolean", default: false } },
});
const command = positionals[0];
if (command !== "plan" && command !== "apply") {
  console.error("使い方: node tools/mail-sync.mjs plan | apply [--delete]");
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

const result = await syncMail({
  model: repo.model,
  client: new XserverClient({
    apiKey: process.env.XSERVER_API_KEY,
    serverName: process.env.XSERVER_SERVER_NAME,
  }),
  domain: MAIL_DOMAIN,
  nameMap,
  mode: command,
  allowDelete: values.delete,
});
console.log(command === "apply" ? "反映の結果:" : "直すことの一覧:");
console.log(result.lines.join("\n"));
process.exit(result.failed ? 1 : 0);
