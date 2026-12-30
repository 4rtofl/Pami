#!/usr/bin/env node
// 定義ファイルを、決まった整形に書き直す。

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "./lib/canonical.mjs";

const root = process.cwd();
const files = ["members.json", "levels.json"];
const walk = (dir) => {
  if (!existsSync(join(root, dir))) return;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile() && path.endsWith(".json")) files.push(path);
  }
};
walk("mail");
walk("cloudflare");

let failed = false;
for (const path of files) {
  if (!existsSync(join(root, path))) continue;
  const text = readFileSync(join(root, path), "utf8");
  try {
    const formatted = canonical(JSON.parse(text));
    if (formatted !== text) {
      writeFileSync(join(root, path), formatted);
      console.log(`${path}: 整形した`);
    }
  } catch (error) {
    console.error(`${path}: JSON として読めない: ${error.message}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
