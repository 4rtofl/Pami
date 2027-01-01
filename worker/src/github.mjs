// GitHub とのやり取り。Webhook の署名の検査、GitHub App としての認証、API の呼び出し。
// Web の標準の機能だけを使う。Workers でも Node でも動く。

import { isDefinitionPath } from "../../tools/lib/repo.mjs";

const API = "https://api.github.com";
export const COMMITS_PER_PAGE = 30;
const encoder = new TextEncoder();

function base64url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64(text) {
  return Uint8Array.from(atob(text.replace(/\s/g, "")), (char) => char.charCodeAt(0));
}

// Webhook の本文が、GitHub から届いたものかを確かめる。body はバイト列のまま渡す。
export async function verifySignature(secret, body, header) {
  if (!secret || typeof header !== "string" || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signature = Uint8Array.from(header.slice(7).match(/../g), (pair) => parseInt(pair, 16));
  return crypto.subtle.verify("HMAC", key, signature, body);
}

function derLength(length) {
  if (length < 0x80) return [length];
  const bytes = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

// GitHub が渡す秘密鍵は PKCS#1（BEGIN RSA PRIVATE KEY）。Web Crypto が読める PKCS#8 に包む。
function wrapPkcs1(pkcs1) {
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const body = [...version, ...rsaEncryption, 0x04, ...derLength(pkcs1.length), ...pkcs1];
  return new Uint8Array([0x30, ...derLength(body.length), ...body]);
}

async function importPrivateKey(pem) {
  // シークレットに入れるときに、改行が「\n」という文字になっていても読めるようにする。
  const text = String(pem).replace(/\\n/g, "\n");
  const der = fromBase64(text.replace(/-----[^-]+-----/g, ""));
  const pkcs8 = text.includes("BEGIN RSA PRIVATE KEY") ? wrapPkcs1(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

// GitHub App として名乗るための、短い時間だけ使える署名つきの札（JWT）。
export async function appJwt(appId, pem, nowSeconds) {
  const key = await importPrivateKey(pem);
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = { iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(appId) };
  const payload = base64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64url(new Uint8Array(signature))}`;
}

export class GitHubError extends Error {
  constructor(status, operation) {
    super(`GitHub の API が失敗した（${operation}、状態 ${status}）`);
    this.status = status;
  }
}

export class GitHub {
  // repository は「持ち主/名前」。fetchImpl は、包んだ fetch を渡す。
  constructor({ appId, privateKey, repository, fetchImpl, now = () => Date.now() }) {
    this.appId = appId;
    this.privateKey = privateKey;
    this.repository = repository;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.tokenPromise = null;
    this.blobs = new Map();
  }

  async call(operation, method, path, body, bearer) {
    const response = await this.fetchImpl(`${API}${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${bearer}`,
        "User-Agent": "pami-worker",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new GitHubError(response.status, operation);
    return response.status === 204 ? null : response.json();
  }

  // このリポジトリだけに使えるトークン。1 回の処理の間、使い回す。
  token() {
    this.tokenPromise ??= (async () => {
      const jwt = await appJwt(this.appId, this.privateKey, Math.floor(this.now() / 1000));
      const installation = await this.call("インストールの取得", "GET", `/repos/${this.repository}/installation`, null, jwt);
      const result = await this.call(
        "トークンの発行",
        "POST",
        `/app/installations/${installation.id}/access_tokens`,
        { repositories: [this.repository.split("/")[1]] },
        jwt,
      );
      return result.token;
    })();
    return this.tokenPromise;
  }

  async api(operation, method, path, body) {
    return this.call(operation, method, `/repos/${this.repository}${path}`, body, await this.token());
  }

  async branchHead(branch) {
    const ref = await this.api("ブランチの先頭の取得", "GET", `/git/ref/heads/${branch}`);
    return ref.object.sha;
  }

  pull(number) {
    return this.api("Pull Request の取得", "GET", `/pulls/${number}`);
  }

  async openPulls(base) {
    const pulls = await this.api("Pull Request の一覧の取得", "GET", `/pulls?state=open&base=${base}&per_page=100`);
    return pulls.map((pull) => pull.number);
  }

  // Pull Request が変えたファイルのパス。名前を変えたファイルは、元の名前と新しい名前の両方を入れる。
  async pullPaths(number) {
    const paths = new Set();
    let count = 0;
    for (let page = 1; page <= 30; page += 1) {
      const files = await this.api("変更されたファイルの取得", "GET", `/pulls/${number}/files?per_page=100&page=${page}`);
      for (const file of files) {
        paths.add(file.filename);
        if (file.previous_filename) paths.add(file.previous_filename);
      }
      count += files.length;
      if (files.length < 100) break;
    }
    // GitHub は 3000 件までしか返さない。それ以上あるかもしれないときは、判定しない。
    return { paths: [...paths].sort(), tooMany: count >= 3000 };
  }

  // Pull Request のレビュー。古い順に並ぶ。
  async reviews(number) {
    const reviews = [];
    for (let page = 1; page <= 30; page += 1) {
      const items = await this.api("レビューの取得", "GET", `/pulls/${number}/reviews?per_page=100&page=${page}`);
      reviews.push(...items);
      if (items.length < 100) break;
    }
    return reviews;
  }

  // あるファイルを変えたコミット。新しい順に並ぶ。1 ページは COMMITS_PER_PAGE 件。
  commitsFor(branch, path, page = 1) {
    const query = `sha=${branch}&path=${encodeURIComponent(path)}&per_page=${COMMITS_PER_PAGE}&page=${page}`;
    return this.api("コミットの一覧の取得", "GET", `/commits?${query}`);
  }

  // あるコミットの時点の、ファイルの中身。ふつうのファイルでなければ null。
  async fileAt(sha, path) {
    const file = await this.api("ファイルの取得", "GET", `/contents/${path}?ref=${sha}`);
    if (file?.type !== "file" || typeof file.content !== "string") return null;
    return new TextDecoder().decode(fromBase64(file.content));
  }

  // あるコミットを main に入れた Pull Request。
  pullsOf(sha) {
    return this.api("コミットの Pull Request の取得", "GET", `/commits/${sha}/pulls?per_page=100`);
  }

  // 2 つのコミットが分かれたところのコミット。
  async mergeBase(base, head) {
    const compare = await this.api("分かれたコミットの取得", "GET", `/compare/${base}...${head}?per_page=1`);
    return compare.merge_base_commit.sha;
  }

  blob(sha) {
    if (!this.blobs.has(sha)) {
      this.blobs.set(
        sha,
        this.api("ファイルの取得", "GET", `/git/blobs/${sha}`).then((blob) =>
          new TextDecoder().decode(fromBase64(blob.content)),
        ),
      );
    }
    return this.blobs.get(sha);
  }

  // あるコミットの定義ファイル。パスから中身への対応を返す。
  // ふつうのファイルでないもの（シンボリックリンク、サブモジュール）は、中身を null にする。
  async definitionFiles(sha) {
    const tree = await this.api("ファイルの一覧の取得", "GET", `/git/trees/${sha}?recursive=1`);
    if (tree.truncated) throw new Error("ファイルが多すぎて、一覧を読み切れなかった");
    const entries = tree.tree.filter((entry) => entry.type !== "tree" && isDefinitionPath(entry.path));
    const files = new Map();
    await Promise.all(
      entries.map(async (entry) => {
        const regular = entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
        files.set(entry.path, regular ? await this.blob(entry.sha) : null);
      }),
    );
    return files;
  }

  createCheckRun({ name, sha, conclusion, title, summary }) {
    return this.api("チェックの結果の登録", "POST", "/check-runs", {
      name,
      head_sha: sha,
      status: "completed",
      conclusion,
      output: { title, summary: summary.slice(0, 60000) },
    });
  }

  // 人に知らせることを、Issue に書く。同じ題の Issue が開いていれば、そこにコメントする。
  // 直前に書いたものと同じ内容なら、書かない。毎日同じことを書き足さないため。
  async notify(title, body) {
    const issues = await this.api("Issue の一覧の取得", "GET", "/issues?state=open&per_page=100");
    const issue = issues.find((item) => !item.pull_request && item.title === title && item.user?.type === "Bot");
    if (!issue) {
      await this.api("Issue の作成", "POST", "/issues", { title, body });
      return "created";
    }
    let last = issue.body ?? "";
    if (issue.comments > 0) {
      const page = Math.ceil(issue.comments / 100);
      const comments = await this.api("コメントの取得", "GET", `/issues/${issue.number}/comments?per_page=100&page=${page}`);
      if (comments.length > 0) last = comments[comments.length - 1].body ?? "";
    }
    if (last.trim() === body.trim()) return "same";
    await this.api("コメントの作成", "POST", `/issues/${issue.number}/comments`, { body });
    return "commented";
  }
}
