// GitHub の API の代わりに、メモリーの中で動くもの。Worker のテストで使う。

import { generateKeyPairSync } from "node:crypto";

export const REPO = "example/pami";
export const KEYS = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export class FakeGitHub {
  constructor() {
    this.commits = new Map(); // コミット → { パス: 中身 か { mode, type, text } }
    this.branches = new Map();
    this.pulls = new Map();
    this.mergeBases = new Map(); // 「元...先」→ 分かれたコミット
    this.issues = [];
    this.comments = new Map();
    this.checkRuns = [];
    this.requests = [];
    this.blobs = new Map();
    this.reviews = new Map(); // Pull Request の番号 → レビューの配列
    this.history = new Map(); // パス → そのファイルを変えたコミット（新しい順）
    this.commitPulls = new Map(); // コミット → そのコミットを入れた Pull Request の配列
    this.down = false;
  }

  blobSha(text) {
    for (const [sha, value] of this.blobs) if (value === text) return sha;
    const sha = `blob${this.blobs.size + 1}`;
    this.blobs.set(sha, text);
    return sha;
  }

  tree(sha) {
    const files = this.commits.get(sha);
    return Object.entries(files).map(([path, value]) => {
      const entry = typeof value === "string" ? { mode: "100644", type: "blob", text: value } : value;
      return { path, mode: entry.mode, type: entry.type, sha: this.blobSha(entry.text ?? "") };
    });
  }

  fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    this.requests.push(`${method} ${pathname}`);
    if (this.down) return json({ message: "down" }, 503);
    if (!/^Bearer \S+$/.test(init.headers?.Authorization ?? "")) return json({}, 401);

    const repo = `/repos/${REPO}`;
    if (pathname === `${repo}/installation`) return json({ id: 7 });
    if (pathname === "/app/installations/7/access_tokens") {
      this.tokenRequest = body;
      return json({ token: "installation-token" }, 201);
    }
    if (!pathname.startsWith(repo)) return json({}, 404);
    const path = pathname.slice(repo.length);
    let match;

    if ((match = path.match(/^\/git\/ref\/heads\/(.+)$/))) return json({ object: { sha: this.branches.get(match[1]) } });
    if ((match = path.match(/^\/git\/trees\/(.+)$/))) {
      if (!this.commits.has(match[1])) return json({}, 404);
      return json({ truncated: false, tree: this.tree(match[1]) });
    }
    if ((match = path.match(/^\/git\/blobs\/(.+)$/))) {
      const text = this.blobs.get(match[1]);
      return json({ encoding: "base64", content: Buffer.from(text, "utf8").toString("base64").replace(/(.{60})/g, "$1\n") });
    }
    if ((match = path.match(/^\/compare\/(.+)\.\.\.(.+)$/))) {
      return json({ merge_base_commit: { sha: this.mergeBases.get(`${match[1]}...${match[2]}`) ?? match[1] } });
    }
    if (path === "/pulls" && method === "GET") {
      return json([...this.pulls.values()].filter((pull) => pull.state === "open").map((pull) => ({ number: pull.number })));
    }
    if ((match = path.match(/^\/pulls\/(\d+)$/))) return json(this.pulls.get(Number(match[1])));
    if ((match = path.match(/^\/pulls\/(\d+)\/reviews$/))) {
      const page = Number(searchParams.get("page") ?? 1);
      return json((this.reviews.get(Number(match[1])) ?? []).slice((page - 1) * 100, page * 100));
    }
    if (path === "/commits" && method === "GET") {
      const page = Number(searchParams.get("page") ?? 1);
      const perPage = Number(searchParams.get("per_page") ?? 30);
      const commits = (this.history.get(searchParams.get("path")) ?? []).map((sha) => ({ sha }));
      return json(commits.slice((page - 1) * perPage, page * perPage));
    }
    if ((match = path.match(/^\/commits\/([^/]+)\/pulls$/))) return json(this.commitPulls.get(match[1]) ?? []);
    if ((match = path.match(/^\/contents\/(.+)$/))) {
      const value = this.commits.get(searchParams.get("ref"))?.[match[1]];
      if (value === undefined) return json({ message: "Not Found" }, 404);
      if (typeof value !== "string") return json({ type: "symlink" });
      return json({ type: "file", encoding: "base64", content: Buffer.from(value, "utf8").toString("base64") });
    }
    if ((match = path.match(/^\/pulls\/(\d+)\/files$/))) {
      const page = Number(searchParams.get("page") ?? 1);
      return json(this.pulls.get(Number(match[1])).files.slice((page - 1) * 100, page * 100));
    }
    if (path === "/check-runs" && method === "POST") {
      this.checkRuns.push(body);
      return json({ id: this.checkRuns.length }, 201);
    }
    if (path === "/issues" && method === "GET") {
      return json(this.issues.map((issue) => ({ ...issue, comments: (this.comments.get(issue.number) ?? []).length })));
    }
    if (path === "/issues" && method === "POST") {
      const issue = { number: this.issues.length + 1, title: body.title, body: body.body, user: { type: "Bot" } };
      this.issues.push(issue);
      return json(issue, 201);
    }
    if ((match = path.match(/^\/issues\/(\d+)\/comments$/))) {
      const number = Number(match[1]);
      if (!this.comments.has(number)) this.comments.set(number, []);
      if (method === "GET") return json(this.comments.get(number));
      this.comments.get(number).push({ body: body.body });
      return json({}, 201);
    }
    return json({ message: `にせの GitHub にない: ${method} ${path}` }, 404);
  };
}
