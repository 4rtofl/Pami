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
    { level: "owners", path: "cloudflare/projects/*.json" },
    { level: 2, path: "cloudflare/hostnames.json" },
    { level: "dns", path: "cloudflare/dns.json" },
    { level: 3, path: "cloudflare/account.json" },
  ],
};

export const ACCOUNT = {
  build_token: "shared-build-token",
  known_tokens: ["admin-token"],
  limits: { d1: 3, kv: 3, queues: 5, r2: 3, vectorize: 2, workers: 5 },
  max_deletions: 3,
  project_limits: {},
  protected: [],
  zones: ["4rtofl.org", "gasho.app"],
};

// Cloudflare の定義ファイル。projects は、プロジェクトの名前から中身への対応。dns は、DNS のレコードの配列。渡さなければ、置かない。
export function cloudflareFiles(projects = {}, { hostnames = {}, routes = {}, account = {}, dns } = {}) {
  return {
    "cloudflare/account.json": { ...ACCOUNT, ...account },
    "cloudflare/hostnames.json": { hostnames, routes },
    ...(dns ? { "cloudflare/dns.json": { records: dns } } : {}),
    ...Object.fromEntries(Object.entries(projects).map(([name, value]) => [`cloudflare/projects/${name}.json`, value])),
  };
}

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
  // subdomains は、「サブドメイン.ドメイン」からメモへの対応。
  constructor(accounts = {}, subdomains = {}) {
    this.accounts = new Map(Object.entries(accounts));
    this.subdomains = new Map(Object.entries(subdomains));
    this.dkim = new Map();
    this.calls = [];
    // 失敗させる操作の名前。
    this.broken = new Set();
  }
  fail(operation) {
    if (this.broken.has(operation)) throw new Error(`エックスサーバーの API が失敗した（${operation}）`);
  }
  // 実際の API と同じく、その名前のドメインのアドレスだけを返す。アドレスが 1 つもないサブドメインは、見つからないと返す。
  async listAccounts(domain) {
    const found = [...this.accounts]
      .filter(([address]) => address.endsWith(`@${domain}`))
      .map(([mail_address, account]) => ({ mail_address, memo: account.memo, quota_mb: account.quotaMb }));
    if (found.length === 0 && this.subdomains.has(domain)) {
      throw Object.assign(new Error("見つからない"), { status: 404 });
    }
    return found;
  }
  async listSubdomains() {
    return [...this.subdomains].map(([subdomain, memo]) => ({ subdomain, memo }));
  }
  async createSubdomain(fqdn, memo) {
    this.fail("サブドメインの作成");
    this.calls.push(["subdomain", fqdn]);
    this.subdomains.set(fqdn, memo);
  }
  async deleteSubdomain(fqdn) {
    this.calls.push(["delete-subdomain", fqdn]);
    this.subdomains.delete(fqdn);
  }
  dkimRecord(fqdn) {
    return { hostname: `default._domainkey.${fqdn}`, content: `v=DKIM1; k=rsa; p=${"A".repeat(300)}${fqdn.length}` };
  }
  async getDkim(fqdn) {
    this.fail("DKIM の取得");
    const enabled = this.dkim.get(fqdn) === true || !fqdn.includes(".", fqdn.indexOf(".") + 1);
    return { enabled, record: enabled ? this.dkimRecord(fqdn) : null };
  }
  async enableDkim(fqdn) {
    this.calls.push(["dkim", fqdn]);
    this.dkim.set(fqdn, true);
    return { enabled: true, record: this.dkimRecord(fqdn) };
  }
  async setPassword(address, password) {
    this.fail("パスワードの変更");
    if (password.length < 8 || password.length > 45) throw new Error("パスワードの長さが合わない");
    this.calls.push(["password", address]);
    this.accounts.get(address).password = password;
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
