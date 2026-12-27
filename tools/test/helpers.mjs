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

// 既定の定義ファイル。files には、置き換えるものを渡す。値が文字列ならそのまま、null なら置かない。
export function defaultFiles(files = {}) {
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
  const result = {};
  for (const [path, value] of Object.entries(all)) {
    if (value === null) continue;
    result[path] = typeof value === "string" ? value : canonical(value);
  }
  return result;
}

// 既定の定義ファイルを、一時フォルダーに書く。
export function makeRepo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "pami-test-"));
  for (const [path, text] of Object.entries(defaultFiles(files))) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

// エックスサーバーの代わりに、メモリーの中で動くもの。
export class FakeClient {
  constructor(accounts = {}) {
    this.accounts = new Map(Object.entries(accounts));
    this.calls = [];
  }
  async listAccounts() {
    return [...this.accounts].map(([mail_address, account]) => ({ mail_address, memo: account.memo, quota_mb: account.quotaMb }));
  }
  async createAccount({ address, password, quotaMb, memo }) {
    // エックスサーバーは、8 文字以上 45 文字以内だけを受け付ける。
    if (password.length < 32 || password.length > 45) throw new Error("パスワードの長さが合わない");
    this.calls.push(["create", address]);
    this.accounts.set(address, { memo, quotaMb, forwarding: { addresses: [], keep: true }, password });
  }
  async deleteAccount(address) {
    this.calls.push(["delete", address]);
    this.accounts.delete(address);
  }
  async getForwarding(address) {
    return this.accounts.get(address).forwarding;
  }
  async setForwarding(address, forwarding) {
    this.calls.push(["forwarding", address]);
    this.accounts.get(address).forwarding = forwarding;
  }
}
