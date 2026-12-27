// テスト用の定義ファイルを、一時フォルダーに作る。

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonical } from "../lib/canonical.mjs";

export const MEMBERS = [
  { github_id: 1, name: "alice" },
  { github_id: 2, name: "bob" },
  { github_id: 3, name: "carol" },
];

export const LEVELS = {
  default: 3,
  rules: [
    { level: 0, path: "*/members/{applicant}.json" },
    { level: 1, path: "*/members/{member}.json" },
    { level: 2, path: "mail/subdomains.json" },
    { level: 3, path: "mail/admin.json" },
    { level: 3, path: "mail/revocations.json" },
    { level: 3, path: "members.json" },
    { level: 3, path: "docs/approval.md" },
    { level: 2, path: "docs/**" },
    { level: 2, path: "README.md" },
  ],
};

export function box(overrides = {}) {
  return { aliases: [], password_generation: 0, stopped_aliases: [], subdomain_aliases: {}, ...overrides };
}

// files には、既定の内容を置き換えるものを渡す。値が文字列ならそのまま、そうでなければ整形して書く。
export function makeRepo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "pami-test-"));
  const all = {
    "members.json": { members: MEMBERS },
    "levels.json": LEVELS,
    "mail/admin.json": box(),
    "mail/subdomains.json": { subdomains: [] },
    "mail/revocations.json": { admin: 0, alice: 0, bob: 0, carol: 0 },
    "mail/members/alice.json": box(),
    "mail/members/bob.json": box(),
    "mail/members/carol.json": box(),
    ...files,
  };
  for (const [path, value] of Object.entries(all)) {
    if (value === null) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === "string" ? value : canonical(value));
  }
  return root;
}
