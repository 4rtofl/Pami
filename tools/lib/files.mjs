// 手元のフォルダーから、定義ファイルを読む。Node でだけ動く。

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadDefinitions } from "./repo.mjs";

// パスから中身への対応を作る。ふつうのファイルでないもの（シンボリックリンクなど）は、中身を null にする。
export function readDefinitionFiles(root) {
  const files = new Map();
  const visit = (path, walk) => {
    let stat;
    try {
      stat = lstatSync(join(root, path));
    } catch {
      return;
    }
    if (stat.isFile()) {
      files.set(path, readFileSync(join(root, path), "utf8"));
    } else if (stat.isDirectory() && walk) {
      for (const name of readdirSync(join(root, path)).sort()) visit(`${path}/${name}`, true);
    } else {
      files.set(path, null);
    }
  };
  visit("members.json", false);
  visit("levels.json", false);
  visit("mail", true);
  visit("cloudflare", true);
  return files;
}

export function loadRepo(root) {
  return loadDefinitions(readDefinitionFiles(root));
}
