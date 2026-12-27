import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { box, defaultFiles, FakeClient } from "../../tools/test/helpers.mjs";
import { createGateway, jobsFor } from "../src/gateway.mjs";
import { createMail } from "../src/mail.mjs";
import { FakeGitHub, KEYS, REPO } from "./fake-github.mjs";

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
  };
  const worker = createGateway({ fetch: github.fetch });

  // 反映の Worker。エックスサーバーの鍵だけを持つ。受付の Worker は、PAMI を通して呼ぶ。
  const mailEnv = {
    MAIL: queue("MAIL"),
    PAMI: {
      definitions: () => worker.definitions(env),
      report: (result) => worker.report(env, structuredClone(result)),
    },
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
  return { github, xserver, env, mailEnv, worker, mail, sent, runJob };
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
    { queue: "JOBS", body: { type: "recheck" } },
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
  assert.equal(github.checkRuns.length, 1);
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

test("2 つの Worker は、相手の鍵を持たない", () => {
  const { env, mailEnv } = setup();
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith("XSERVER")), []);
  assert.deepEqual(Object.keys(mailEnv).filter((key) => key.startsWith("GITHUB")), []);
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
