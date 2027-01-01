#!/usr/bin/env node
// 定義と、Cloudflare の今の状態を比べて、することの一覧と、定義にないものの一覧を出す。書き換えない。
//
// 使い方:
//   CLOUDFLARE_API_TOKEN=<読み取りのトークン> CLOUDFLARE_ACCOUNT_ID=<ID> node tools/cloudflare-plan.mjs
//   node tools/cloudflare-plan.mjs --inventory <一覧のファイル>
//
// 一覧のファイルは、名前だけの一覧（JSON）。このリポジトリには入れない。
// pami-cf-workers が覚えていることは、手元からは分からない。何も覚えていないものとして比べる。

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CloudflareApi } from "./lib/cloudflare/api.mjs";
import { stateFromInventory } from "./lib/cloudflare/inventory.mjs";
import { overview } from "./lib/cloudflare/overview.mjs";
import { readState } from "./lib/cloudflare/state.mjs";
import { loadRepo } from "./lib/files.mjs";

const { values } = parseArgs({
  options: { root: { type: "string", default: process.cwd() }, inventory: { type: "string" } },
});

const { errors, model } = loadRepo(values.root);
if (errors.length > 0) {
  console.error(["定義ファイルに誤りがある。", ...errors.map((error) => `- ${error}`)].join("\n"));
  process.exit(1);
}
if (model.cloudflare === null) {
  console.error("Cloudflare の定義がない。");
  process.exit(1);
}
try {
  const state = values.inventory
    ? stateFromInventory(JSON.parse(readFileSync(values.inventory, "utf8")))
    : await readState(
        new CloudflareApi({ token: process.env.CLOUDFLARE_API_TOKEN, accountId: process.env.CLOUDFLARE_ACCOUNT_ID }),
        model.cloudflare,
      );
  console.log(overview(model.cloudflare, state).lines.join("\n"));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
