import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { box, cloudflareFiles, defaultFiles, FakeClient } from "../../tools/test/helpers.mjs";
import { CloudflareDns } from "../src/cloudflare.mjs";
import { createDns } from "../src/dns.mjs";
import { createGateway, jobsFor } from "../src/gateway.mjs";
import { createMail } from "../src/mail.mjs";
import { FakeCloudflare, TOKEN, ZONE_ID } from "./fake-cloudflare.mjs";
import { FakeGitHub, KEYS, REPO } from "./fake-github.mjs";
import { guarded, keyFor } from "./keys.mjs";

const SECRET = "webhook-secret";
const DOMAIN = "4rtofl.org";

// にせの GitHub、にせのエックスサーバー、にせのキューをつないだ、2 つの Worker を作る。
function setup({ files = {}, accounts = {}, keys = true } = {}) {
  const github = new FakeGitHub();
  github.commits.set("main1", defaultFiles(files));
  github.branches.set("main", "main1");
  const xserver = new FakeClient(accounts);
  const sent = [];
  const queue = (name) => ({ send: async (body) => sent.push({ queue: name, body }) });

  // 受付の Worker。GitHub の鍵だけを持つ。
  const env = {
    GITHUB_REPOSITORY: REPO,
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_APP_ID: "123",
    GITHUB_APP_PRIVATE_KEY: KEYS.privateKey,
    JOBS: queue("JOBS"),
    MAIL: queue("MAIL"),
    REGISTER: queue("REGISTER"),
    CLOUDFLARE: queue("CLOUDFLARE"),
  };
  const worker = createGateway({ fetch: github.fetch });

  // DNS 専用の Worker。Cloudflare の DNS の鍵だけを持つ。
  const cloudflare = new FakeCloudflare([
    { type: "MX", name: DOMAIN, content: "sv1.example.net", priority: 10, comment: "手作業" },
    { type: "TXT", name: DOMAIN, content: '"v=spf1 +mx ~all"', comment: "手作業" },
    { type: "TXT", name: `_dmarc.${DOMAIN}`, content: '"v=DMARC1; p=none"', comment: "手作業" },
    { type: "TXT", name: `default._domainkey.${DOMAIN}`, content: xserver.dkimRecord(DOMAIN).content, comment: "手作業" },
  ]);
  const dnsEnv = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ZONE_ID: ZONE_ID };
  const dns = createDns({
    cloudflare: (workerEnv) =>
      new CloudflareDns({ token: workerEnv.CLOUDFLARE_API_TOKEN, zoneId: workerEnv.CLOUDFLARE_ZONE_ID, fetchImpl: cloudflare.fetch }),
  });

  // 反映の Worker。エックスサーバーの鍵だけを持つ。受付の Worker は PAMI を、DNS 専用の Worker は DNS を通して呼ぶ。
  const mailEnv = {
    MAIL: queue("MAIL"),
    KEY_TO_PAMI: keyFor("pami-mail", "pami"),
    KEY_TO_PAMI_DNS: keyFor("pami-mail", "pami-dns"),
    DNS: guarded(keyFor("pami-mail", "pami-dns"), { sync: (request) => dns.sync(dnsEnv, structuredClone(request)) }),
    PAMI: guarded(keyFor("pami-mail", "pami"), {
      definitions: () => worker.definitions(env),
      report: (result) => worker.report(env, structuredClone(result)),
    }),
    ...(keys ? { XSERVER_API_KEY: "key", XSERVER_SERVER_NAME: "server" } : {}),
  };
  const mail = createMail({ xserver: () => xserver });

  const deliver = async (target, targetEnv, body, attempts) => {
    const message = { body, attempts, outcome: null, ack() { this.outcome = "ack"; }, retry(options) { this.outcome = options; } };
    await target.queue({ messages: [message] }, targetEnv);
    return message.outcome;
  };
  const runJob = (body, attempts = 1) =>
    body.type === "apply" || body.type === "reconcile"
      ? deliver(mail, mailEnv, body, attempts)
      : deliver(worker, env, body, attempts);
  return { github, xserver, cloudflare, env, mailEnv, dnsEnv, worker, mail, sent, runJob };
}

function webhook(event, payload, { secret = SECRET, path = "/github/webhook", method = "POST" } = {}) {
  const body = JSON.stringify(payload);
  return new Request(`https://pami.example${path}`, {
    method,
    headers: {
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
    body: method === "POST" ? body : undefined,
  });
}

const pushToMain = { ref: "refs/heads/main", repository: { full_name: REPO } };
const pullOpened = {
  action: "opened",
  repository: { full_name: REPO },
  pull_request: { number: 5, base: { ref: "main" } },
};

// Pull Request を、にせの GitHub に置く。
function addPull(github, { files, changed, userId = 1, base = "main1" }) {
  github.commits.set("head1", defaultFiles(files));
  github.mergeBases.set("main1...head1", base);
  github.pulls.set(5, {
    number: 5,
    state: "open",
    base: { ref: "main" },
    head: { sha: "head1" },
    user: { id: userId },
    files: changed.map((filename) => ({ filename })),
  });
}

test("Webhook: 決まった場所への POST だけを受ける", async () => {
  const { worker, env } = setup();
  assert.equal((await worker.fetch(webhook("push", pushToMain, { path: "/" }), env)).status, 404);
  assert.equal((await worker.fetch(webhook("push", pushToMain, { method: "GET" }), env)).status, 404);
});

test("Webhook: 鍵が置かれていなければ、受けない", async () => {
  const { worker, env, sent } = setup();
  delete env.GITHUB_WEBHOOK_SECRET;
  assert.equal((await worker.fetch(webhook("push", pushToMain), env)).status, 503);
  assert.deepEqual(sent, []);
});

test("Webhook: 署名が違えば、受けない", async () => {
  const { worker, env, sent } = setup();
  assert.equal((await worker.fetch(webhook("push", pushToMain, { secret: "wrong" }), env)).status, 401);
  assert.deepEqual(sent, []);
});

test("Webhook: ほかのリポジトリからの知らせは捨てる", async () => {
  const { worker, env, sent } = setup();
  const response = await worker.fetch(webhook("push", { ...pushToMain, repository: { full_name: "other/repo" } }), env);
  assert.equal(await response.text(), "ignored");
  assert.deepEqual(sent, []);
});

test("Webhook: main への push で、反映と、検査のやり直しをキューに入れる", async () => {
  const { worker, env, sent } = setup();
  assert.equal((await worker.fetch(webhook("push", pushToMain), env)).status, 202);
  assert.deepEqual(sent, [
    { queue: "MAIL", body: { type: "apply" } },
    { queue: "REGISTER", body: { type: "sync" } },
    { queue: "JOBS", body: { type: "recheck" } },
    { queue: "CLOUDFLARE", body: { type: "apply" } },
  ]);
});

test("Webhook: Pull Request が開かれたら、検査をキューに入れる", async () => {
  const { worker, env, sent } = setup();
  await worker.fetch(webhook("pull_request", pullOpened), env);
  assert.deepEqual(sent, [{ queue: "JOBS", body: { type: "check", number: 5 } }]);
});

test("キューに入れない知らせ", () => {
  assert.deepEqual(jobsFor("push", { ref: "refs/heads/feature" }), []);
  assert.deepEqual(jobsFor("push", { ref: "refs/heads/main", deleted: true }), []);
  assert.deepEqual(jobsFor("pull_request", { ...pullOpened, action: "closed" }), []);
  assert.deepEqual(jobsFor("pull_request", { action: "opened", pull_request: { number: 1, base: { ref: "dev" } } }), []);
  assert.deepEqual(jobsFor("issues", { action: "opened" }), []);
});

test("毎日の起動で、照合をキューに入れる", async () => {
  const { mail, mailEnv, sent } = setup();
  await mail.scheduled({}, mailEnv);
  assert.deepEqual(sent, [{ queue: "MAIL", body: { type: "reconcile" } }]);
});

test("検査: レベルと操作の一覧を、チェックの結果として返す", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: { "mail/members/bob.json": box({ aliases: ["figma"] }) }, changed: ["mail/members/bob.json"] });
  assert.equal(await runJob({ type: "check", number: 5 }), "ack");
  assert.deepEqual(github.checkRuns.map((item) => item.name), ["Pami の検査", "Pami の承認"]);
  const run = github.checkRuns[0];
  assert.equal(run.name, "Pami の検査");
  assert.equal(run.head_sha, "head1");
  assert.equal(run.conclusion, "success");
  assert.equal(run.output.title, "レベル 1");
  assert.ok(run.output.summary.includes("承認が要るメンバー: bob"));
  assert.ok(run.output.summary.includes("bob に届くエイリアス figma の追加"));
});

test("検査: 定義に誤りがあれば、失敗にする", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: { "mail/members/alice.json": box({ aliases: ["abuse"] }) }, changed: ["mail/members/alice.json"] });
  await runJob({ type: "check", number: 5 });
  assert.equal(github.checkRuns[0].conclusion, "failure");
  assert.ok(github.checkRuns[0].output.summary.includes("予約されている"));
});

test("検査: シンボリックリンクは、定義として読まない", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: {}, changed: ["mail/members/alice.json"] });
  github.commits.get("head1")["mail/members/alice.json"] = { mode: "120000", type: "blob", text: "mail/admin.json" };
  await runJob({ type: "check", number: 5 });
  assert.equal(github.checkRuns[0].conclusion, "failure");
  assert.ok(github.checkRuns[0].output.summary.includes("ふつうのファイルではない"));
});

test("検査: 判定の規則は main のものを使う。Pull Request の中で変えても効かない", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: { "levels.json": { default: 0, rules: [] } }, changed: ["levels.json"] });
  await runJob({ type: "check", number: 5 });
  assert.equal(github.checkRuns[0].output.title, "レベル 3");
});

test("検査: 操作の一覧は、分かれたコミットと比べて作る", async () => {
  // main はあとから discord を足した。この Pull Request は、それより前から分かれている。
  const { github, runJob } = setup({ files: { "mail/admin.json": box({ aliases: ["discord"] }) } });
  github.commits.set("old1", defaultFiles());
  addPull(github, { files: { "mail/members/alice.json": box({ aliases: ["figma"] }) }, changed: ["mail/members/alice.json"], base: "old1" });
  await runJob({ type: "check", number: 5 });
  const summary = github.checkRuns[0].output.summary;
  assert.ok(summary.includes("alice に届くエイリアス figma の追加"));
  assert.ok(!summary.includes("discord"), "main で増えたものを、この Pull Request の操作に数えない");
  assert.equal(github.checkRuns[0].output.title, "レベル 0");
});

test("検査: 閉じた Pull Request は検査しない", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: {}, changed: [] });
  github.pulls.get(5).state = "closed";
  assert.equal(await runJob({ type: "check", number: 5 }), "ack");
  assert.equal(github.checkRuns.length, 0);
});

test("検査: 途中で失敗したら、やり直す。最後の試みでもだめなら、失敗を残す", async () => {
  const { github, runJob } = setup();
  addPull(github, { files: {}, changed: [] });
  github.commits.delete("head1");
  assert.deepEqual(await runJob({ type: "check", number: 5 }, 1), { delaySeconds: 60 });
  assert.equal(github.checkRuns.length, 0);
  assert.equal(await runJob({ type: "check", number: 5 }, 3), "ack");
  assert.equal(github.checkRuns[0].output.title, "検査を実行できなかった");
});

// 承認の結果（2 つ目のチェック）を返す。
async function approvalOf({ files, changed, userId = 1, reviews = [], mode } = {}) {
  const context = setup();
  if (mode) context.env.APPROVAL_MODE = mode;
  addPull(context.github, { files, changed, userId });
  context.github.reviews.set(5, reviews);
  assert.equal(await context.runJob({ type: "check", number: 5 }), "ack");
  const run = context.github.checkRuns.find((item) => item.name === "Pami の承認");
  return { conclusion: run.conclusion, title: run.output.title, summary: run.output.summary, sha: run.head_sha };
}
const approve = (id, commit = "head1", state = "APPROVED") => ({ user: { id }, state, commit_id: commit });
const adminChange = { files: { "mail/admin.json": box({ aliases: ["discord"] }) }, changed: ["mail/admin.json"] };
const bobChange = { files: { "mail/members/bob.json": box({ aliases: ["figma"] }) }, changed: ["mail/members/bob.json"] };

test("承認: レベル 0 は、承認が要らない", async () => {
  const result = await approvalOf({ files: { "mail/members/alice.json": box({ aliases: ["figma"] }) }, changed: ["mail/members/alice.json"] });
  assert.deepEqual([result.conclusion, result.title, result.sha], ["success", "承認は要らない", "head1"]);
});

test("承認: レベル 1 は、そのメンバー本人の承認が要る。ほかのメンバーの承認では足りない", async () => {
  assert.equal((await approvalOf({ ...bobChange, reviews: [approve(3)] })).title, "承認が足りない");
  const ok = await approvalOf({ ...bobChange, reviews: [approve(2)] });
  assert.deepEqual([ok.conclusion, ok.title], ["success", "承認がそろった"]);
});

test("承認: レベル 2 は、申請者以外の誰か 1 人の承認が要る。申請者自身の承認は数えない", async () => {
  const change = { files: { "mail/subdomains.json": { subdomains: ["product-a"] } }, changed: ["mail/subdomains.json"] };
  assert.equal((await approvalOf({ ...change, reviews: [approve(1)] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...change, reviews: [approve(3)] })).title, "承認がそろった");
});

test("承認: レベル 3 は、申請者以外の全員の承認が要る", async () => {
  const one = await approvalOf({ ...adminChange, reviews: [approve(2)] });
  assert.equal(one.title, "承認が足りない");
  assert.ok(one.summary.includes("足りない承認: carol"));
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(3)] })).title, "承認がそろった");
});

test("承認: 新しい変更が push される前の承認、取り消された承認、メンバー以外の承認は数えない", async () => {
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(3, "old1")] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(3), approve(3, "head1", "CHANGES_REQUESTED")] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(3), approve(3, "head1", "DISMISSED")] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(99)] })).title, "承認が足りない");
  // コメントだけのレビューは、前の承認を変えない。
  assert.equal((await approvalOf({ ...adminChange, reviews: [approve(2), approve(3), approve(3, "head1", "COMMENTED")] })).title, "承認がそろった");
});

test("承認: メンバー以外からの Pull Request は、承認なしにはならない", async () => {
  // メンバーのファイルは、そのメンバー本人の承認が要る。
  const member = { ...bobChange, userId: 99 };
  assert.equal((await approvalOf({ ...member, reviews: [approve(99), approve(1)] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...member, reviews: [approve(2)] })).title, "承認がそろった");
  // レベル 3 は、メンバー全員の承認が要る。
  const admin = { ...adminChange, userId: 99 };
  assert.equal((await approvalOf({ ...admin, reviews: [approve(2), approve(3)] })).title, "承認が足りない");
  assert.equal((await approvalOf({ ...admin, reviews: [approve(1), approve(2), approve(3)] })).title, "承認がそろった");
});

test("承認: 必須にしていない間は、足りなくても失敗にしない。必須にすると、失敗にする", async () => {
  const lacking = await approvalOf(adminChange);
  assert.equal(lacking.conclusion, "neutral");
  assert.ok(lacking.summary.includes("承認を必須にしていない"));
  assert.equal((await approvalOf({ ...adminChange, mode: "enforce" })).conclusion, "failure");
  // 検査に失敗した Pull Request は、承認がそろっていても、そろったとは言わない。
  const broken = { files: { "mail/members/alice.json": box({ aliases: ["abuse"] }) }, changed: ["mail/members/alice.json"], mode: "enforce" };
  assert.deepEqual(await approvalOf(broken).then((result) => [result.conclusion, result.title]), ["failure", "判定しなかった"]);
});

test("承認: maintain のときは、足りない承認を表示するだけで、失敗にしない", async () => {
  const lacking = await approvalOf({ ...adminChange, reviews: [approve(2)], mode: "maintain" });
  assert.deepEqual([lacking.conclusion, lacking.title], ["neutral", "承認が足りない"]);
  assert.ok(lacking.summary.includes("足りない承認: carol"));
  assert.ok(lacking.summary.includes("承認を必須にしていない"));
});

test("Webhook: レビューが付いたか、取り消されたら、検査をキューに入れる", () => {
  const review = (action, base = "main") => jobsFor("pull_request_review", { action, pull_request: { number: 5, base: { ref: base } } });
  assert.deepEqual(review("submitted"), [{ queue: "JOBS", body: { type: "check", number: 5 } }]);
  assert.deepEqual(review("dismissed"), [{ queue: "JOBS", body: { type: "check", number: 5 } }]);
  assert.deepEqual(review("submitted", "other"), []);
  assert.deepEqual(review("unknown"), []);
});

test("検査のやり直し: 開いている Pull Request を、すべてキューに入れる", async () => {
  const { github, sent, runJob } = setup();
  addPull(github, { files: {}, changed: [] });
  await runJob({ type: "recheck" });
  assert.deepEqual(sent, [{ queue: "JOBS", body: { type: "check", number: 5 } }]);
});

test("反映: 受信箱を作り、結果を main のコミットに残す", async () => {
  const { github, xserver, runJob } = setup({ files: { "mail/admin.json": box({ aliases: ["discord"] }) } });
  assert.equal(await runJob({ type: "apply" }), "ack");
  assert.deepEqual([...xserver.accounts.keys()].sort(), ["admin", "alice", "bob", "carol", "discord"].map((name) => `${name}@${DOMAIN}`));
  assert.deepEqual(xserver.accounts.get(`discord@${DOMAIN}`).forwarding, { addresses: [`admin@${DOMAIN}`], keep: false });
  const run = github.checkRuns[0];
  assert.equal(run.name, "メールの反映");
  assert.equal(run.head_sha, "main1");
  assert.equal(run.conclusion, "success");
  assert.ok(!run.output.summary.includes("@"), "結果に、アドレスを書かない");
  assert.equal(github.issues.length, 0);
});

test("反映: 鍵がなければ、エックスサーバーに触らない", async () => {
  const { github, xserver, runJob } = setup({ keys: false });
  assert.equal(await runJob({ type: "apply" }), "ack");
  assert.equal(xserver.calls.length, 0);
  assert.equal(github.checkRuns[0].conclusion, "neutral");
});

test("GitHub App の鍵がなければ、GitHub にもエックスサーバーにも触らない", async () => {
  const { github, xserver, env, runJob } = setup();
  delete env.GITHUB_APP_PRIVATE_KEY;
  assert.deepEqual(await runJob({ type: "apply" }), { delaySeconds: 60 });
  assert.deepEqual(await runJob({ type: "check", number: 5 }), { delaySeconds: 60 });
  assert.equal(github.requests.length, 0);
  assert.equal(xserver.calls.length, 0);
});

test("それぞれの Worker は、ほかの Worker の鍵を持たない", () => {
  const { env, mailEnv, dnsEnv } = setup();
  const secrets = (target) => Object.keys(target).filter((key) => /^(GITHUB_APP|GITHUB_WEBHOOK|XSERVER|CLOUDFLARE)_/.test(key)).sort();
  assert.deepEqual(secrets(env), ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "GITHUB_WEBHOOK_SECRET"]);
  assert.deepEqual(secrets(mailEnv), ["XSERVER_API_KEY", "XSERVER_SERVER_NAME"]);
  assert.deepEqual(secrets(dnsEnv), ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID"]);
});

test("反映: サブドメインを、エックスサーバーと DNS に作り、アドレスを作る", async () => {
  const files = {
    "mail/subdomains.json": { subdomains: ["product-a"] },
    "mail/admin.json": box({ subdomain_aliases: { "product-a": ["postmaster"] } }),
  };
  const { github, xserver, cloudflare, runJob } = setup({ files });
  assert.equal(await runJob({ type: "apply" }), "ack");
  const host = `product-a.${DOMAIN}`;
  assert.equal(xserver.subdomains.get(host), "pami:mail");
  assert.deepEqual(xserver.accounts.get(`postmaster@${host}`).forwarding, { addresses: [`admin@${DOMAIN}`], keep: false });
  assert.deepEqual(cloudflare.at("MX", host).map((record) => [record.content, record.priority]), [["sv1.example.net", 10]]);
  assert.equal(cloudflare.at("TXT", host)[0].content, '"v=spf1 +mx ~all"');
  assert.equal(cloudflare.at("TXT", `default._domainkey.${host}`).length, 1);
  const run = github.checkRuns[0];
  assert.equal(run.conclusion, "success");
  assert.ok(run.output.summary.includes("- サブドメイン product-a の MX: 作った"));
  assert.ok(!run.output.summary.includes("@"), "結果に、アドレスを書かない");
  assert.ok(!run.output.summary.includes("sv1.example.net"), "結果に、サーバーの名前を書かない");

  // 定義から消すと、main に入ったときの反映で、アドレス、DNS のレコード、サブドメインを消す。
  github.commits.set("main2", defaultFiles());
  github.branches.set("main", "main2");
  assert.equal(await runJob({ type: "reconcile" }), "ack");
  assert.equal(xserver.subdomains.has(host), true);
  assert.equal(cloudflare.at("MX", host).length, 1);
  assert.equal(await runJob({ type: "apply" }), "ack");
  assert.equal(xserver.subdomains.has(host), false);
  assert.equal(xserver.accounts.has(`postmaster@${host}`), false);
  assert.equal(cloudflare.records.length, 4);
});

test("反映: DNS が失敗したら、やり直す。エックスサーバーの側は進める", async () => {
  const files = {
    "mail/subdomains.json": { subdomains: ["product-a"] },
    "mail/members/alice.json": box({ subdomain_aliases: { "product-a": ["support"] } }),
  };
  const { github, xserver, cloudflare, runJob } = setup({ files });
  cloudflare.down = true;
  assert.deepEqual(await runJob({ type: "apply" }), { delaySeconds: 300 });
  assert.equal(github.checkRuns[0].conclusion, "failure");
  assert.equal(xserver.accounts.has(`support@product-a.${DOMAIN}`), true);
  cloudflare.down = false;
  assert.equal(await runJob({ type: "apply" }, 2), "ack");
  assert.equal(github.checkRuns[1].conclusion, "success");
  assert.equal(cloudflare.at("MX", `product-a.${DOMAIN}`).length, 1);
});

test("反映: 古い合図があとから届いても、main の今の定義を反映する", async () => {
  const { github, xserver, runJob } = setup({ files: { "mail/admin.json": box({ aliases: ["discord"] }) } });
  await runJob({ type: "apply" });
  // main が進み、discord が消えて figma が増えた。
  github.commits.set("main2", defaultFiles({ "mail/admin.json": box({ aliases: ["figma"] }) }));
  github.branches.set("main", "main2");
  await runJob({ type: "apply" });
  // 1 つ目の合図が、やり直しで、あとから届いた。
  await runJob({ type: "apply" }, 2);
  assert.equal(xserver.accounts.has(`figma@${DOMAIN}`), true);
  assert.equal(xserver.accounts.has(`discord@${DOMAIN}`), false);
  assert.equal(github.checkRuns.at(-1).head_sha, "main2");
});

test("反映の Worker に届いた、知らない種類の仕事は捨てる", async () => {
  const { mail, mailEnv, xserver, github } = setup();
  const message = { body: { type: "check", number: 1 }, attempts: 1, outcome: null, ack() { this.outcome = "ack"; }, retry() { this.outcome = "retry"; } };
  await mail.queue({ messages: [message] }, mailEnv);
  assert.equal(message.outcome, "ack");
  assert.equal(xserver.calls.length + github.requests.length, 0);
});

test("反映: 定義に誤りがあれば、反映せずに知らせる", async () => {
  const { github, xserver, runJob } = setup({ files: { "mail/admin.json": "{" } });
  assert.equal(await runJob({ type: "apply" }), "ack");
  assert.equal(xserver.calls.length, 0);
  assert.equal(github.checkRuns[0].conclusion, "failure");
  assert.equal(github.issues.length, 1);
});

test("反映: main に入ったときは、定義から消えたエイリアスを消す。毎日の照合では消さない", async () => {
  const alias = { memo: "pami:alias", forwarding: { addresses: [`admin@${DOMAIN}`], keep: false } };
  const a = setup({ accounts: { [`old@${DOMAIN}`]: alias } });
  await a.runJob({ type: "reconcile" });
  assert.equal(a.xserver.accounts.has(`old@${DOMAIN}`), true);
  assert.equal(a.github.checkRuns.length, 0, "毎日の照合は、コミットに結果を残さない");

  const b = setup({ accounts: { [`old@${DOMAIN}`]: alias } });
  await b.runJob({ type: "apply" });
  assert.equal(b.xserver.accounts.has(`old@${DOMAIN}`), false);
});

test("照合: 定義にない転送先を上書きして、Issue で知らせる。同じ内容は2回書かない", async () => {
  const { github, xserver, runJob } = setup();
  await runJob({ type: "apply" });
  const inbox = `manual@${DOMAIN}`;
  xserver.accounts.set(inbox, { memo: "", forwarding: { addresses: [], keep: true } });
  xserver.accounts.get(`bob@${DOMAIN}`).forwarding = { addresses: ["someone@outside.test"], keep: true };

  await runJob({ type: "reconcile" });
  assert.deepEqual(xserver.accounts.get(`bob@${DOMAIN}`).forwarding.addresses, []);
  assert.equal(github.issues.length, 1);
  assert.ok(github.issues[0].body.includes("定義にない転送先"));
  assert.ok(!github.issues[0].body.includes("outside.test"), "Issue に、転送先を書かない");
  assert.ok(!github.issues[0].body.includes("manual"), "Issue に、実際のアドレス名を書かない");

  // 次の日。手で作られたアドレスは残っているが、知らせる内容が前と違う（転送先は直った）ので、コメントする。
  await runJob({ type: "reconcile" });
  assert.equal(github.comments.get(1).length, 1);
  // その次の日。内容が前の日と同じなので、書かない。
  await runJob({ type: "reconcile" });
  assert.equal(github.comments.get(1).length, 1);
});

test("反映: 失敗したら、時間を置いてやり直す。最後の試みで、Issue に書く", async () => {
  const { github, xserver, runJob } = setup();
  xserver.createAccount = async () => {
    throw new Error("エックスサーバーの API が失敗した（作成、状態 500）");
  };
  assert.deepEqual(await runJob({ type: "apply" }, 1), { delaySeconds: 300 });
  assert.equal(github.checkRuns[0].conclusion, "failure");
  assert.equal(github.issues.length, 0);
  assert.equal(await runJob({ type: "apply" }, 3), "ack");
  assert.equal(github.issues.length, 1);
});

test("反映: 対応表が読めなければ、反映しない", async () => {
  const { xserver, mailEnv, github, runJob } = setup();
  mailEnv.MAIL_ADDRESS_NAMES = "{";
  await runJob({ type: "apply" });
  assert.equal(xserver.calls.length, 0);
  assert.equal(github.checkRuns[0].conclusion, "failure");
});

test("GitHub が落ちているときは、やり直す", async () => {
  const { github, runJob } = setup();
  github.down = true;
  assert.deepEqual(await runJob({ type: "apply" }), { delaySeconds: 60 });
});

test("検査: Cloudflare のプロジェクトは、main の持ち主で判定する。Pull Request の中で書き換えても効かない", async () => {
  const before = cloudflareFiles({ foo: { owners: ["bob"] } });
  const after = cloudflareFiles({ foo: { owners: ["alice"], d1: ["foo-db"] } });
  const { github, env, runJob } = setup({ files: before });
  env.APPROVAL_MODE = "enforce";
  addPull(github, { files: after, changed: ["cloudflare/projects/foo.json"] });
  await runJob({ type: "check", number: 5 });
  assert.deepEqual(github.checkRuns.map((run) => run.conclusion), ["success", "failure"]);
  assert.ok(github.checkRuns[0].output.summary.includes("承認が要るメンバー: bob"));
  assert.ok(github.checkRuns[1].output.summary.includes("足りない承認: bob"));

  github.reviews.set(5, [{ user: { id: 2 }, state: "APPROVED", commit_id: "head1" }]);
  await runJob({ type: "check", number: 5 });
  assert.equal(github.checkRuns[3].conclusion, "success");
});

test("反映: Cloudflare の定義は、メールの Worker に渡さない。誤りがあっても、メールの反映は止まらない", async () => {
  const { github, worker, env, runJob } = setup({ files: { "cloudflare/projects/foo.json": "{" } });
  const { files } = await worker.definitions(env);
  assert.equal(files.some(([path]) => path.startsWith("cloudflare/")), false);
  await runJob({ type: "apply" });
  assert.equal(github.checkRuns[0].conclusion, "success");
});

test("検査: 番号が正の整数でない合図は、GitHub を呼ばずに捨てる", async () => {
  const { github, runJob } = setup();
  for (const number of [undefined, null, "5", "5/files", 0, -1, 1.5, [5], { toString: () => "5" }]) {
    assert.equal(await runJob({ type: "check", number }), "ack");
  }
  assert.deepEqual(github.requests, []);
});
