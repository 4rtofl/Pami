// Cloudflare を管理する 4 つの Worker を、にせの GitHub とにせの Cloudflare につないで確かめる。

import assert from "node:assert/strict";
import { test } from "node:test";
import { CloudflareApi } from "../../tools/lib/cloudflare/api.mjs";
import { cloudflareFiles, defaultFiles } from "../../tools/test/helpers.mjs";
import { createCfAccount, VIEW_MS } from "../src/cf-account.mjs";
import { createCfData } from "../src/cf-data.mjs";
import { createCfWorkers, secretProblem } from "../src/cf-workers.mjs";
import { createCf } from "../src/cf.mjs";
import { CLOUDFLARE_CHECK_NAME, CLOUDFLARE_ISSUE_TITLE, CLOUDFLARE_NAME, createGateway } from "../src/gateway.mjs";
import { REQUEST_MS } from "../src/register.mjs";
import { ACCOUNT_ID, BUILD_TOKEN, FakeCloudflareApi, TOKENS } from "./fake-cf-api.mjs";
import { FakeGitHub, KEYS, REPO } from "./fake-github.mjs";
import { guarded, keyFor } from "./keys.mjs";

class FakeStorage {
  constructor() {
    this.values = new Map();
  }
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }
}

function setup(projects = {}, options = {}, { mode = "apply", more = {} } = {}) {
  const github = new FakeGitHub();
  const api = new FakeCloudflareApi();
  const gateway = createGateway({ fetch: github.fetch });
  const gatewayEnv = { GITHUB_REPOSITORY: REPO, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: KEYS.privateKey };
  const clock = { now: Date.UTC(2026, 11, 31) };
  const notices = [];
  const queued = [];
  const storage = new FakeStorage();
  let names = {};

  // 呼ぶ側ごとに、違う鍵を渡すことを確かめる。
  const pami = (caller) => ({
    KEY_TO_PAMI: keyFor(caller, "pami"),
    PAMI: guarded(keyFor(caller, "pami"), {
      definitions: () => gateway.cloudflareDefinitions(gatewayEnv),
      applicant: (request) => gateway.cloudflareApplicant(gatewayEnv, structuredClone(request)),
      report: (result) => gateway.cloudflareReport(gatewayEnv, structuredClone(result)),
    }),
  });
  const make = (token) => () => new CloudflareApi({ token, accountId: ACCOUNT_ID, fetchImpl: api.fetch });
  const env = (caller, rest) => ({ ...pami(caller), CLOUDFLARE_MODE: mode, CLOUDFLARE_API_TOKEN: "x", CLOUDFLARE_ACCOUNT_ID: "x", ...rest });
  const now = () => clock.now;

  const account = createCfAccount({ api: make(TOKENS.account), now });
  const accountEnv = env("pami-cf-account");
  const data = createCfData({ api: make(TOKENS.data) });
  const dataEnv = env("pami-cf-data");
  let ids = 0;
  const workers = createCfWorkers({ api: make(TOKENS.workers), builds: make(TOKENS.builds), now, newId: () => `request-${(ids += 1)}` });
  const workersEnv = env("pami-cf-workers", {
    KEY_TO_PAMI_CF_ACCOUNT: keyFor("pami-cf-workers", "pami-cf-account"),
    ACCOUNT: guarded(keyFor("pami-cf-workers", "pami-cf-account"), {
      issue: (name) => account.issue(accountEnv, name),
      prune: () => account.prune(accountEnv),
    }),
    NOTICES: { send: async (body) => notices.push(body) },
  });
  const cf = createCf({ api: make(TOKENS.read) });
  const cfEnv = env("pami-cf", {
    KEY_TO_PAMI_CF_DATA: keyFor("pami-cf", "pami-cf-data"),
    KEY_TO_PAMI_CF_WORKERS: keyFor("pami-cf", "pami-cf-workers"),
    CLOUDFLARE: { send: async (body) => queued.push(body) },
    DATA: guarded(keyFor("pami-cf", "pami-cf-data"), {
      reflect: (sha) => data.reflect(dataEnv, sha),
      cleanup: (sha) => data.cleanup(dataEnv, sha),
    }),
    WORKERS: guarded(keyFor("pami-cf", "pami-cf-workers"), {
      reflect: (sha) => workers.reflect(storage, workersEnv, sha),
      cleanup: (sha) => workers.cleanup(storage, workersEnv, sha),
      placed: () => workers.placed(storage),
    }),
  });
  const memory = { load: async () => structuredClone(names), save: async (value) => (names = structuredClone(value)) };

  let count = 0;
  // main に、新しい定義を入れる。pull は、その Pull Request を出した人の ID。
  const merge = (next, nextOptions = {}, { pull = 1, more: files = {} } = {}) => {
    const before = github.commits.get(github.branches.get("main")) ?? {};
    count += 1;
    const sha = `main${count}`;
    const after = defaultFiles({ ...cloudflareFiles(next, nextOptions), ...files });
    github.commits.set(sha, after);
    github.branches.set("main", sha);
    for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[path] !== after[path]) github.history.set(path, [sha, ...(github.history.get(path) ?? [])]);
    }
    github.commitPulls.set(sha, [{ number: count, merged_at: "2026-12-31T00:00:00Z", base: { ref: "main" }, user: { id: pull } }]);
    return sha;
  };
  merge(projects, options, { more });

  const run = async (type = "apply", attempts = 1) => {
    const message = { body: { type }, attempts, outcome: null, ack() { this.outcome = "ack"; }, retry(value) { this.outcome = value; } };
    await cf.queue({ messages: [message] }, cfEnv, memory);
    return message.outcome;
  };
  const last = (name) => github.checkRuns.filter((check) => check.name === name).at(-1);
  const pending = (githubId) => workers.pending(storage, workersEnv, githubId);
  const submit = (githubId, id, value) => workers.submitSecret(storage, workersEnv, githubId, id, value);
  const view = (githubId, id) => workers.issueView(storage, workersEnv, githubId, id);
  const everything = () => JSON.stringify([github.checkRuns, github.issues, [...github.comments], [...storage.values], names, notices]);
  return { github, api, account, accountEnv, data, dataEnv, workers, workersEnv, cf, cfEnv, clock, notices, queued, storage, merge, run, last, pending, submit, view, everything };
}

const worker = (rest = {}) => ({ foo: { owners: ["alice"], workers: { foo: rest } } });
const summary = (context, name = CLOUDFLARE_NAME) => context.last(name).output.summary;

test("1時間ごとの起動で、照合をキューに入れる。知らない仕事は捨てる", async () => {
  const context = setup();
  await context.cf.scheduled({}, context.cfEnv);
  assert.deepEqual(context.queued, [{ type: "reconcile" }]);
  assert.equal(await context.run("other"), "ack");
  assert.equal(context.github.checkRuns.length, 0);
});

test("plan: することを書くだけで、Cloudflare を書き換えない。申請も受け付けない", async () => {
  const context = setup(
    { foo: { owners: ["alice"], d1: ["foo-db"], workers: { foo: { secrets: { KEY: 1 }, view: { alice: 1 } } } } },
    { hostnames: { "foo.4rtofl.org": "foo" } },
    { mode: "plan" },
  );
  assert.equal(await context.run(), "ack");
  assert.deepEqual(context.api.writes, []);
  assert.equal(context.storage.values.size, 0);
  assert.deepEqual(context.notices, []);
  const text = summary(context);
  for (const line of ["D1 foo-db を作る（計画だけ）", "Worker foo を作る（計画だけ）", "シークレット KEY の入力", "ホスト名 foo.4rtofl.org を、Worker foo に付ける"]) {
    assert.ok(text.includes(line), line);
  }
});

test("plan: apply 以外の値と、書き忘れは、plan として扱う", async () => {
  for (const mode of [undefined, "", "Apply", "APPLY", true]) {
    const context = setup({ foo: { owners: "all", kv: ["foo"] } }, {}, { mode: mode ?? null });
    await context.run();
    assert.deepEqual(context.api.writes, [], String(mode));
  }
});

test("作る: 5 種類と、空の Worker を作る。もう一度動かしても、何もしない", async () => {
  const context = setup({
    foo: {
      owners: ["alice", "bob"],
      d1: ["foo-db"],
      kv: ["foo-cache"],
      queues: ["foo-jobs"],
      r2: ["foo-files"],
      vectorize: { "foo-index": { dimensions: 768, metric: "cosine" } },
      workers: { foo: {} },
    },
  });
  assert.equal(await context.run(), "ack");
  const { api } = context;
  assert.deepEqual([api.d1[0].name, api.kv[0].title, api.queues[0].queue_name, api.r2[0].name], ["foo-db", "foo-cache", "foo-jobs", "foo-files"]);
  assert.deepEqual(api.vectorize, [{ name: "foo-index", config: { dimensions: 768, metric: "cosine" } }]);
  assert.deepEqual(api.workers.get("foo").tags, ["pami-project:foo", "pami-owner:alice", "pami-owner:bob"]);
  assert.deepEqual(api.workers.get("foo").subdomain, { enabled: false, previews_enabled: false });
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  assert.equal(context.last(CLOUDFLARE_CHECK_NAME).conclusion, "success");
  assert.equal(context.github.issues.length, 0);

  const before = api.writes.length;
  await context.run();
  assert.equal(api.writes.length, before);
  assert.equal(summary(context), "することは、なかった。");
});

test("作る: 同じ名前の Worker があれば、上書きしない", async () => {
  const context = setup(worker());
  // 一覧に出たあとで、ほかの人が同じ名前の Worker を作った。
  const { route } = context.api;
  context.api.route = function (method, path, ...rest) {
    if (path === "/workers/scripts/foo/settings" && !this.workers.has("foo")) this.addWorker("foo", { secrets: ["OLD"] });
    return route.call(this, method, path, ...rest);
  };
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  assert.equal(context.api.overwritten, undefined);
  assert.ok(context.api.workers.get("foo").secrets.has("OLD"));
});

test("守るプロジェクトは、書き換えない。足りなければ知らせる", async () => {
  const context = setup(
    { pami: { owners: "all", d1: ["pami-db"], queues: ["pami-jobs"], removed: { kv: ["pami-old"] }, workers: { pami: { secrets: { KEY: 1 } } } } },
    { account: { protected: ["pami"] } },
  );
  context.api.kv.push({ id: "kv", title: "pami-old" });
  context.api.addWorker("pami");
  await context.run();
  assert.deepEqual(context.api.writes, []);
  assert.ok(summary(context, CLOUDFLARE_CHECK_NAME).includes("守るプロジェクトの D1 pami-db が、Cloudflare にない"));
});

test("消す: removed にあるものだけを消す。定義にないものは、知らせるだけ", async () => {
  const project = { owners: ["alice"], d1: ["foo-db"], kv: ["foo-cache"], workers: { foo: {} } };
  const context = setup({ foo: project });
  await context.run();
  context.api.d1.push({ uuid: "secret-uuid", name: "stray" });
  context.merge({ foo: { owners: ["alice"], kv: ["foo-cache"], removed: { d1: ["foo-db"], workers: ["foo"] } } });
  assert.equal(await context.run(), "ack");
  assert.deepEqual(context.api.d1.map((item) => item.name), ["stray"]);
  assert.equal(context.api.workers.size, 0);
  assert.equal(context.api.kv.length, 1);
  const check = context.last(CLOUDFLARE_CHECK_NAME);
  assert.equal(check.conclusion, "neutral");
  assert.ok(check.output.summary.includes("D1 stray が、定義にない"));
  assert.equal(context.github.issues[0].title, CLOUDFLARE_ISSUE_TITLE);
  // ID は、公開される場所に書かない。
  assert.equal(JSON.stringify([context.github.checkRuns, context.github.issues]).includes("secret-uuid"), false);
});

test("消す: 1回の上限を超えたら、作る操作も含めて、何も始めない", async () => {
  const context = setup(
    { foo: { owners: ["alice"], queues: ["foo-new"], removed: { d1: ["foo-a", "foo-b"], workers: ["foo-c", "foo-d"] } } },
    { account: { max_deletions: 3 } },
  );
  context.api.d1.push({ uuid: "a", name: "foo-a" }, { uuid: "b", name: "foo-b" });
  context.api.addWorker("foo-c");
  context.api.addWorker("foo-d");
  assert.equal(await context.run(), "ack");
  assert.deepEqual(context.api.writes, []);
  assert.ok(summary(context).includes("4 個"));
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "failure");
  assert.equal(context.github.issues.length, 1);
});

test("消す: 書き込む Worker も、自分で上限を確かめる", async () => {
  const context = setup({ foo: { owners: ["alice"], removed: { d1: ["foo-a", "foo-b"], workers: ["foo-c", "foo-d"] } } }, { account: { max_deletions: 1 } });
  context.api.d1.push({ uuid: "a", name: "foo-a" }, { uuid: "b", name: "foo-b" });
  context.api.addWorker("foo-c");
  context.api.addWorker("foo-d");
  assert.equal((await context.data.cleanup(context.dataEnv, "main1")).failed, true);
  assert.equal((await context.workers.cleanup(context.storage, context.workersEnv, "main1")).failed, true);
  assert.deepEqual(context.api.writes, []);
});

test("消す: 作る操作で失敗したら、消す操作には進まない", async () => {
  const context = setup({ foo: { owners: ["alice"], queues: ["foo-jobs"], removed: { d1: ["foo-db"] } } });
  context.api.d1.push({ uuid: "a", name: "foo-db" });
  context.api.broken.add("POST /queues");
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  assert.equal(context.api.d1.length, 1);
  assert.equal(context.github.issues.length, 0);
  assert.equal(await context.run("apply", 3), "ack");
  assert.equal(context.github.issues.length, 1);
  assert.equal(context.everything().includes("LEAK"), false);
  context.api.broken.clear();
  await context.run();
  assert.equal(context.api.d1.length, 0);
});

test("消す: 中身のある R2 は消えずに残り、失敗として知らせる", async () => {
  const context = setup({ foo: { owners: ["alice"], removed: { r2: ["foo-files"] } } });
  context.api.r2.push({ name: "foo-files" });
  context.api.fullBuckets.add("foo-files");
  await context.run("apply", 3);
  assert.equal(context.api.r2.length, 1);
  assert.ok(summary(context).includes("空のバケットだけを消せる"));
  assert.equal(context.github.issues.length, 1);
});

const two = { foo: { owners: ["alice"], workers: { foo: {}, "foo-b": {} } } };
const oneRemoved = { foo: { owners: ["alice"], workers: { "foo-b": {} }, removed: { workers: ["foo"] } } };
const attached = (name) => ({ hostnames: { "foo.4rtofl.org": name }, routes: { "x.4rtofl.org/a/*": name } });

test("消す: Worker を消すときは、ホスト名とルートを、先に付け替えるか、外す", async () => {
  for (const next of [attached("foo-b"), {}]) {
    const context = setup(two, attached("foo"));
    await context.run();
    context.merge(oneRemoved, next);
    await context.run();
    const { api } = context;
    assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
    assert.deepEqual([...api.workers.keys()], ["foo-b"]);
    assert.equal(api.writes.at(-1), "workers DELETE /workers/scripts/foo");
    // 付け替えたものは、前の Worker を消しても残る。
    const left = next.hostnames ? ["foo-b"] : [];
    assert.deepEqual([api.domains.map((item) => item.service), api.routes.map((item) => item.script)], [left, left]);
  }
});

test("消す: この仕組みが付けたのではないホスト名かルートが付いた Worker は、消さずに知らせる", async () => {
  const hand = {
    "ホスト名 hand.4rtofl.org": (api) => api.domains.push({ id: "1", hostname: "hand.4rtofl.org", service: "foo" }),
    "ルート gasho.app/x": (api) => api.routes.push({ id: "2", zone: "zone-gasho.app", pattern: "gasho.app/x", script: "foo" }),
  };
  for (const [name, attach] of Object.entries(hand)) {
    for (const mode of ["plan", "apply"]) {
      const context = setup(oneRemoved, {}, { mode });
      context.api.addWorker("foo");
      attach(context.api);
      await context.run("apply", 3);
      assert.ok(context.api.workers.has("foo"));
      assert.equal(context.api.domains.length + context.api.routes.length, 1);
      const text = summary(context);
      if (mode === "plan") assert.ok(text.includes(`Worker foo を消す（計画だけ。${name} が付いているあいだは、消さない）`), text);
      else assert.ok(text.includes(`Worker foo を消す: 失敗した（${name} が付いているので、消さなかった）`), text);
    }
  }
});

test("消す: ホスト名を付け替えられなかったか、外せなかったら、Worker を消さない", async () => {
  for (const [next, broken] of [[attached("foo-b"), "PUT /workers/domains"], [{}, "DELETE /workers/domains"]]) {
    const context = setup(two, attached("foo"));
    await context.run();
    context.merge(oneRemoved, next);
    context.api.broken.add(broken);
    assert.deepEqual(await context.run(), { delaySeconds: 300 });
    assert.ok(context.api.workers.has("foo"));
    assert.deepEqual(context.api.domains.map((item) => item.service), ["foo"]);
    context.api.broken.clear();
    await context.run();
    assert.deepEqual([...context.api.workers.keys()], ["foo-b"]);
  }
});

test("消す: Workers Builds から外せなければ、Worker を消さない。次の反映で、外すところからやり直す", async () => {
  const context = setup(build());
  await context.run();
  const { api } = context;
  context.merge({ foo: { owners: ["alice"], repository: { id: 42, name: "4rtofl/foo" }, removed: { workers: ["foo"] } } });
  api.broken.add("DELETE /builds/workers");
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  assert.ok(api.workers.has("foo"));
  assert.equal(api.builds.size, 1);
  assert.ok(summary(context).includes("Worker foo を消す: 失敗した（Workers Builds から外せていないので、消さなかった）"));
  assert.deepEqual((await context.workers.placed(context.storage)).builds, ["foo"]);
  api.broken.clear();
  assert.equal(await context.run(), "ack");
  assert.deepEqual([api.workers.size, api.builds.size], [0, 0]);
  assert.deepEqual((await context.workers.placed(context.storage)).builds, []);
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  sharedIsKept(context);
});

test("消す: 接続が、もう外れていても、Worker を消せる", async () => {
  const context = setup(build());
  await context.run();
  context.api.builds.clear();
  context.merge({ foo: { owners: ["alice"], removed: { workers: ["foo"] } } });
  await context.run();
  assert.equal(context.api.workers.size, 0);
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  sharedIsKept(context);
});

test("main が先に進んでいたら、書き込む側は何もしない", async () => {
  const context = setup({ foo: { owners: ["alice"], d1: ["foo-db"], workers: { foo: {} } } });
  assert.equal((await context.data.reflect(context.dataEnv, "old")).moved, true);
  assert.equal((await context.data.cleanup(context.dataEnv, undefined)).moved, true);
  assert.equal((await context.workers.reflect(context.storage, context.workersEnv, "old")).moved, true);
  assert.equal((await context.workers.cleanup(context.storage, context.workersEnv, "old")).moved, true);
  assert.deepEqual(context.api.writes, []);
  context.cfEnv.DATA.reflect = async () => ({ moved: true, failed: false, lines: [] });
  assert.equal(await context.run(), "ack");
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "neutral");
});

test("定義に誤りがあれば、反映せずに知らせる。鍵がなければ、触らない", async () => {
  const context = setup({ foo: { owners: ["mallory"] } });
  assert.equal(await context.run(), "ack");
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "failure");
  await assert.rejects(context.data.reflect(context.dataEnv, "main1"), /誤りがある/);
  const empty = setup(worker());
  delete empty.cfEnv.CLOUDFLARE_API_TOKEN;
  assert.equal(await empty.run(), "ack");
  assert.equal(empty.last(CLOUDFLARE_NAME).conclusion, "neutral");
  assert.deepEqual(empty.api.writes, []);
});

test("シークレット: 申請者が入力した値を入れる。値は、どこにも残さない", async () => {
  const context = setup({ foo: { owners: ["alice", "bob"], workers: { foo: { secrets: { KEY: 1 } } } } }, {}, {});
  await context.run();
  assert.deepEqual(context.notices, [{ type: "request", source: "cloudflare", githubId: 1 }]);
  const [request] = await context.pending(1);
  assert.deepEqual([request.kind, request.worker, request.secret], ["secret", "foo", "KEY"]);
  assert.deepEqual(await context.pending(2), []);
  assert.equal((await context.submit(2, request.id, "x")).ok, false);
  assert.equal((await context.submit(1, "other", "x")).ok, false);
  assert.equal((await context.submit(1, "__proto__", "x")).ok, false);

  const value = `-----BEGIN KEY-----\n${"a".repeat(3000)}\n-----END KEY-----\n`;
  assert.deepEqual(await context.submit(1, request.id, value), { ok: true, worker: "foo", secret: "KEY" });
  assert.equal(context.api.workers.get("foo").secrets.get("KEY"), value);
  assert.equal(context.everything().includes("BEGIN KEY"), false);
  assert.equal((await context.submit(1, request.id, value)).ok, false);
  // もう一度反映しても、もう一度は聞かない。
  await context.run();
  assert.deepEqual(await context.pending(1), []);
});

test("シークレット: 値の決まり", () => {
  assert.equal(secretProblem("a".repeat(4000)), null);
  assert.ok(secretProblem("a".repeat(4001)));
  assert.ok(secretProblem(""));
  assert.ok(secretProblem(undefined));
});

test("シークレット: 登録に失敗したら、申請は残る。24 時間で無効になる", async () => {
  const context = setup(worker({ secrets: { KEY: 1 } }));
  await context.run();
  const [{ id }] = await context.pending(1);
  context.api.broken.add("PUT /secrets");
  const result = await context.submit(1, id, "value-1");
  assert.equal(result.ok, false);
  assert.equal(result.reason.includes("LEAK"), false);
  assert.equal((await context.pending(1)).length, 1);
  context.api.broken.clear();
  context.clock.now += REQUEST_MS;
  assert.deepEqual(await context.pending(1), []);
  assert.equal((await context.submit(1, id, "value-1")).ok, false);
});

test("シークレット: 入力のときに、main の定義をもう一度確かめる", async () => {
  const context = setup(worker({ secrets: { KEY: 1 } }));
  await context.run();
  const [{ id }] = await context.pending(1);
  context.merge({ foo: { owners: ["bob"], workers: { foo: { secrets: { KEY: 1 } } } } });
  assert.match((await context.submit(1, id, "x")).reason, /定義が変わった/);
  context.workersEnv.CLOUDFLARE_MODE = "plan";
  assert.match((await context.submit(1, id, "x")).reason, /計画だけ/);
  assert.equal(context.api.workers.get("foo").secrets.size, 0);
});

test("シークレット: 持ち主だと確かめられない申請者からは、受け付けない", async () => {
  const context = setup({ foo: { owners: ["bob"], workers: { foo: { secrets: { KEY: 1 } } } } });
  await context.run();
  assert.deepEqual(context.notices, []);
  assert.ok(summary(context).includes("確かめられなかったので、受け付けなかった"));
});

test("シークレット: 世代番号を増やした人が申請者になる。関係のない変更のコミットは飛ばす", async () => {
  const project = (generation, rest = {}) => ({ foo: { owners: "all", workers: { foo: { secrets: { KEY: generation, ...rest } } } } });
  const context = setup(project(1));
  context.merge(project(2), {}, { pull: 2 });
  for (let i = 0; i < 35; i += 1) context.merge(project(2, i % 2 ? {} : { OTHER: 1 }), {}, { pull: 3 });
  await context.run();
  assert.deepEqual((await context.pending(2)).map((item) => item.secret), ["KEY"]);
  assert.deepEqual(await context.pending(1), []);
});

test("シークレット: 取り込んだものは、入力済みとして扱う。定義から消しても、Worker からは消さない", async () => {
  const context = setup(worker({ secrets: { KEY: 1 } }));
  context.api.addWorker("foo", { secrets: ["KEY"] });
  await context.run();
  assert.deepEqual(context.notices, []);
  context.merge(worker());
  await context.run();
  assert.ok(context.api.workers.get("foo").secrets.has("KEY"));
  assert.ok(summary(context, CLOUDFLARE_CHECK_NAME).includes("シークレット KEY が、定義にない"));
});

test("シークレット: この仕組みが入れたものは、定義から消えたら消す。もう一度 1 から書ける", async () => {
  const context = setup(worker({ secrets: { KEY: 1 } }));
  await context.run();
  await context.submit(1, (await context.pending(1))[0].id, "v");
  context.merge(worker());
  await context.run();
  assert.equal(context.api.workers.get("foo").secrets.size, 0);
  context.merge(worker({ secrets: { KEY: 1 } }));
  await context.run();
  assert.equal((await context.pending(1)).length, 1);
});

test("閲覧用のトークン: 本人が発行する。Worker 1つの読み取りだけで、期限は 90 日", async () => {
  const context = setup({ foo: { owners: ["alice"], workers: { foo: { view: { bob: 1 } } } } });
  await context.run();
  assert.equal(context.api.tokens.length, 0);
  assert.deepEqual(context.notices, [{ type: "request", source: "cloudflare", githubId: 2 }]);
  const [{ id }] = await context.pending(2);
  assert.equal((await context.view(1, id)).ok, false);
  // シークレットの入り口では使えない。
  assert.equal((await context.submit(2, id, "x")).ok, false);
  const result = await context.view(2, id);
  const [token] = context.api.tokens;
  assert.deepEqual([result.ok, result.value, result.expiresAt], [true, `value-of-${token.id}`, context.clock.now + VIEW_MS]);
  assert.equal(token.name, "pami:foo:view:foo:bob");
  assert.equal(token.expires_on, "2027-03-31T00:00:00Z");
  const tag = context.api.workers.get("foo").tag;
  assert.deepEqual(token.policies, [
    {
      effect: "allow",
      permission_groups: [{ id: "group:Individual Workers Metadata Read-Only" }],
      resources: { [`com.cloudflare.api.account.${ACCOUNT_ID}`]: { [`com.cloudflare.edge.worker.script.${tag}`]: "*" } },
    },
  ]);
  assert.equal(context.everything().includes("value-of-"), false);
  assert.equal((await context.view(2, id)).ok, false);

  context.merge({ foo: { owners: ["alice"], workers: { foo: {} } } });
  await context.run();
  assert.equal(context.api.tokens.length, 0);
});

const r2 = (change = {}) => ({
  foo: {
    owners: ["alice"],
    r2: ["foo-files"],
    workers: { foo: {} },
    tokens: { files: { access: "read", bucket: "foo-files", generation: 1, secret: "R2", worker: "foo", ...change } },
  },
});

test("R2 用のトークン: バケット 1つに絞り、Worker のシークレットに入れる。世代番号で作り直す", async () => {
  const context = setup(r2());
  await context.run();
  const [first] = context.api.tokens;
  assert.deepEqual(first.policies[0], {
    effect: "allow",
    permission_groups: [{ id: "group:Workers R2 Storage Bucket Item Read" }],
    resources: { [`com.cloudflare.edge.r2.bucket.${ACCOUNT_ID}_default_foo-files`]: "*" },
  });
  assert.equal(first.expires_on, undefined);
  assert.deepEqual([...context.api.workers.get("foo").secrets], [["R2", `value-of-${first.id}`], ["R2_ID", first.id]]);

  context.merge(r2({ access: "write", generation: 2 }));
  await context.run();
  assert.equal(context.api.tokens.length, 1);
  const [second] = context.api.tokens;
  assert.notEqual(second.id, first.id);
  assert.equal(second.policies[0].permission_groups[0].id, "group:Workers R2 Storage Bucket Item Write");
  assert.equal(context.api.workers.get("foo").secrets.get("R2_ID"), second.id);
  assert.equal(context.everything().includes("value-of-"), false);

  context.merge({ foo: { owners: ["alice"], r2: ["foo-files"], workers: { foo: {} } } });
  await context.run();
  assert.equal(context.api.tokens.length, 0);
  assert.equal(context.api.workers.get("foo").secrets.size, 0);
});

test("トークン: 古いものが消せなければ、失敗として、もう一度作り直す", async () => {
  const context = setup(r2());
  context.api.tokens.push({ id: "old", name: "pami:foo:r2:files" });
  context.api.broken.add("DELETE /tokens");
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  context.api.broken.clear();
  await context.run();
  assert.equal(context.api.tokens.length, 1);
  assert.notEqual(context.api.tokens[0].id, "old");
  assert.equal(context.api.workers.get("foo").secrets.get("R2_ID"), context.api.tokens[0].id);
});

test("トークンを発行する Worker: 定義にない名前、Cloudflare にない相手、plan では、発行しない", async () => {
  const context = setup(r2());
  const issue = (name) => context.account.issue(context.accountEnv, name);
  for (const name of ["pami:foo:r2:other", "pami:foo:deploy:foo", "pami:foo:view:foo:alice", "admin-token", "", undefined, null, 1, ["pami:foo:r2:files"], { name: "pami:foo:r2:files" }]) {
    await assert.rejects(issue(name), /定義にない/, JSON.stringify(name));
  }
  await assert.rejects(issue("pami:foo:r2:files"), /Cloudflare にない/);
  context.api.r2.push({ name: "foo-files" });
  context.accountEnv.CLOUDFLARE_MODE = "plan";
  await assert.rejects(issue("pami:foo:r2:files"), /計画だけ/);
  assert.deepEqual(context.api.writes, []);
});

test("トークンを発行する Worker: 守るプロジェクトの Worker のものは、発行しない", async () => {
  const context = setup({ pami: { owners: "all", workers: { pami: {} } } }, { account: { protected: ["pami"] } });
  context.api.addWorker("pami");
  await assert.rejects(context.account.issue(context.accountEnv, "pami:pami:deploy:pami"), /定義にない/);
});

test("トークンを消すのは、pami: で始まり、定義にないものだけ。知らないものは知らせる", async () => {
  const context = setup(r2());
  context.api.tokens.push({ id: "1", name: "admin-token" }, { id: "2", name: "someone" }, { id: "3", name: "pami:gone:deploy:gone" });
  await context.run();
  assert.deepEqual(context.api.tokens.map((item) => item.name).sort(), ["admin-token", "pami:foo:r2:files", "someone"]);
  const text = summary(context, CLOUDFLARE_CHECK_NAME);
  assert.ok(text.includes("トークン「someone」が、定義にない"));
  assert.equal(text.includes("admin-token"), false);
});

const build = (change = {}, repository = { id: 42, name: "4rtofl/foo" }) => ({
  foo: { owners: ["alice"], repository, workers: { foo: { build: { config: "wrangler.jsonc", root: "/", ...change } } } },
});
// 共用の登録は、はじめのまま残り、登録とトークンを書く呼び出しは 1 つもない。
function sharedIsKept({ api }) {
  assert.deepEqual(api.buildTokens, new FakeCloudflareApi().buildTokens);
  assert.deepEqual(api.writes.filter((line) => line.includes("/tokens")), []);
}

test("デプロイ: 共用のトークンの登録を名前で探して、Workers Builds につなぐ", async () => {
  const context = setup(build());
  await context.run();
  const { api } = context;
  const { tag } = api.workers.get("foo");
  const connected = api.builds.get(tag);
  assert.deepEqual([connected.git_repository.repo_id, connected.git_repository.repo_name, connected.git_repository.branch], ["42", "foo", "main"]);
  assert.equal(connected.production_settings.deploy_command, "npx wrangler deploy --config wrangler.jsonc");
  assert.equal(connected.production_settings.build_token_uuid, "uuid-shared");
  assert.equal(connected.previews_enabled, false);
  // Worker ごとのトークンは、発行しない。頼まれても、断る。
  assert.equal(api.tokens.length, 0);
  await assert.rejects(context.account.issue(context.accountEnv, "pami:foo:deploy:foo"), /定義にない/);
  // UUID は、公開される場所にも、保存領域にも書かない。
  assert.equal(context.everything().includes("uuid-"), false);
  const before = api.writes.length;
  await context.run();
  assert.equal(api.writes.length, before);

  // 設定だけを変えるときは、つなぎ直さない。
  context.merge(build({ root: "/web" }));
  await context.run();
  assert.equal(api.builds.get(tag).production_settings.root_directory, "/web");
  // 本番以外のビルドを切っているあいだは、previews_base_config を送ると断られる。
  const updates = () => api.bodies.filter((item) => item.call === `PATCH /builds/workers/${tag}`).map((item) => item.body);
  assert.deepEqual(updates(), [{ previews_enabled: false, production_settings: { ...connected.production_settings, root_directory: "/web" } }]);

  // リポジトリを変えると、つなぎ直す。
  context.merge(build({ root: "/web" }, { id: 43, name: "4rtofl/foo2" }));
  await context.run();
  assert.equal(api.builds.get(tag).git_repository.repo_id, "43");

  // build を消すと、接続だけを外す。
  context.merge(worker());
  await context.run();
  assert.equal(api.builds.size, 0);
  assert.ok(api.workers.has("foo"));
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  sharedIsKept(context);
});

test("デプロイ: account.json の登録の名前を変えると、次の反映で、つないである設定を直す", async () => {
  const context = setup(build());
  await context.run();
  const { api } = context;
  const { tag } = api.workers.get("foo");
  context.merge(build(), { account: { build_token: "new" } });
  // 新しい登録がまだなければ、前の設定のまま、失敗として知らせる。
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  assert.ok(summary(context).includes("ビルドに使うトークンの登録「new」が、ない"));
  assert.equal(api.builds.get(tag).production_settings.build_token_uuid, "uuid-shared");
  api.buildTokens.push({ build_token_name: "new", build_token_uuid: "uuid-new" });
  await context.run();
  assert.equal(api.builds.get(tag).production_settings.build_token_uuid, "uuid-new");
  assert.ok(summary(context).includes("Worker foo のビルドの設定を直す（済み）"));
  assert.equal(api.writes.filter((line) => line.includes("POST /builds/workers")).length, 1);
  assert.equal(api.buildTokens.length, 3);
});

test("デプロイ: 登録が、ないか、2つ以上あれば、つながずに、失敗として知らせる", async () => {
  const shared = { build_token_name: BUILD_TOKEN, build_token_uuid: "uuid-shared" };
  for (const [tokens, reason] of [[[], "ない"], [[shared, { ...shared, build_token_uuid: "uuid-twin" }], "2つ以上ある"], [[{ build_token_name: BUILD_TOKEN }], "読めなかった"]]) {
    const context = setup(build());
    context.api.buildTokens = tokens;
    assert.equal(await context.run("apply", 3), "ack");
    assert.equal(context.api.builds.size, 0);
    assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "failure");
    assert.ok(summary(context).includes(`ビルドに使うトークンの登録「${BUILD_TOKEN}」`) && summary(context).includes(reason), reason);
    assert.equal(context.github.issues.length, 1);
    assert.equal(context.everything().includes("uuid-"), false);
  }
});

test("デプロイ: 登録の一覧は、次のページまで読む", async () => {
  const context = setup(build());
  context.api.buildTokens.unshift(...Array.from({ length: 60 }, (_, i) => ({ build_token_name: `other-${i}`, build_token_uuid: `uuid-${i}` })));
  await context.run();
  assert.equal([...context.api.builds.values()][0].production_settings.build_token_uuid, "uuid-shared");
});

test("デプロイ: つなげなければ、共用の登録を残したまま、やり直す", async () => {
  const context = setup(build());
  context.api.broken.add("POST /builds/workers");
  assert.deepEqual(await context.run(), { delaySeconds: 300 });
  assert.equal(context.api.builds.size, 0);
  sharedIsKept(context);
  context.api.broken.clear();
  await context.run();
  assert.equal(context.api.builds.size, 1);
  sharedIsKept(context);
});

test("デプロイ: 失敗と返ったのに、つながっていても、つなぎ直せる。build を消せば、外せる", async () => {
  for (const next of [build(), worker()]) {
    const context = setup(build());
    const { api } = context;
    const route = api.route.bind(api);
    api.route = async (method, path, ...rest) => {
      const response = await route(method, path, ...rest);
      return method === "POST" && path === "/builds/workers" ? new Response("", { status: 502 }) : response;
    };
    assert.deepEqual(await context.run(), { delaySeconds: 300 });
    assert.equal(api.builds.size, 1);
    api.route = route;
    context.merge(next);
    await context.run();
    assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
    assert.equal(api.builds.size, next.foo.workers.foo.build ? 1 : 0);
  }
});

test("デプロイ: リポジトリを変える途中で失敗したあと、元に戻しても、つなぎ直す", async () => {
  const context = setup(build());
  await context.run();
  context.merge(build({}, { id: 43, name: "4rtofl/foo2" }));
  context.api.broken.add("POST /builds/workers");
  await context.run();
  assert.equal(context.api.builds.size, 0);
  context.api.broken.clear();
  context.merge(build());
  await context.run();
  assert.equal([...context.api.builds.values()][0].git_repository.repo_id, "42");
});

test("デプロイ: 外で消された Worker を作り直したあと、つなぎ直す", async () => {
  const context = setup(build());
  await context.run();
  const { api } = context;
  const old = api.workers.get("foo").tag;
  api.workers.delete("foo");
  api.builds.delete(old);
  await context.run();
  const { tag } = api.workers.get("foo");
  assert.notEqual(tag, old);
  assert.deepEqual([...api.builds.keys()], [tag]);
  assert.equal(api.builds.get(tag).production_settings.build_token_uuid, "uuid-shared");
  assert.deepEqual((await context.workers.placed(context.storage)).builds, ["foo"]);
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  sharedIsKept(context);
});

test("デプロイ: build が定義になければ、前からある接続には触らない", async () => {
  const context = setup(worker());
  context.api.addWorker("foo", { tags: ["pami-project:foo", "pami-owner:alice"] });
  context.api.builds.set(context.api.workers.get("foo").tag, { by: "hand" });
  await context.run();
  assert.deepEqual(context.api.writes, []);
});

test("ホスト名とルート: 付ける、付け替える、外す", async () => {
  const projects = { foo: { owners: ["alice"], workers: { foo: {}, "foo-b": {} } } };
  const context = setup(projects, { hostnames: { "foo.4rtofl.org": "foo" }, routes: { "x.4rtofl.org/a/*": "foo" } });
  await context.run();
  const now = () => [context.api.domains.map((item) => [item.hostname, item.service]), context.api.routes.map((item) => [item.pattern, item.script])];
  assert.deepEqual(now(), [[["foo.4rtofl.org", "foo"]], [["x.4rtofl.org/a/*", "foo"]]]);
  context.merge(projects, { hostnames: { "foo.4rtofl.org": "foo-b" }, routes: { "x.4rtofl.org/a/*": "foo-b" } });
  await context.run();
  assert.deepEqual(now(), [[["foo.4rtofl.org", "foo-b"]], [["x.4rtofl.org/a/*", "foo-b"]]]);
  // ほかの Worker からの付け替えを許す指定は、付け替えるときだけ送る。
  const domain = { enabled: true, hostname: "foo.4rtofl.org", previews_enabled: false, zone_id: "zone-4rtofl.org", zone_name: "4rtofl.org" };
  assert.deepEqual(context.api.bodies.filter((item) => item.call === "PUT /workers/domains").map((item) => item.body), [
    { ...domain, service: "foo" },
    { ...domain, service: "foo-b", override_existing_origin: true },
  ]);
  context.merge(projects);
  await context.run();
  assert.deepEqual(now(), [[], []]);
});

test("ホスト名: 計画のあとに、ほかの Worker に付いていたら、奪わずに失敗する", async () => {
  const context = setup({ foo: { owners: ["alice"], workers: { foo: {} } } }, { hostnames: { "foo.4rtofl.org": "foo" } });
  const { api } = context;
  const route = api.route.bind(api);
  api.route = (method, path, ...rest) => {
    if (method === "PUT" && path === "/workers/domains") api.domains.push({ id: "1", hostname: "foo.4rtofl.org", service: "other" });
    return route(method, path, ...rest);
  };
  await context.run();
  assert.deepEqual(api.domains.map((item) => item.service), ["other"]);
  assert.ok(summary(context).includes("状態 409"));
  assert.deepEqual((await context.workers.placed(context.storage)).hostnames, []);
});

test("ホスト名: この仕組みが付けたのではないものは、付け替えも、外しもしない", async () => {
  const projects = { foo: { owners: ["alice"], workers: { foo: {}, other: {} } } };
  const context = setup(projects, { hostnames: { "foo.4rtofl.org": "foo" } });
  context.api.addWorker("other");
  context.api.domains.push({ id: "1", hostname: "foo.4rtofl.org", service: "other" }, { id: "2", hostname: "hand.4rtofl.org", service: "other" });
  context.api.routes.push({ id: "3", zone: "zone-gasho.app", pattern: "gasho.app/x", script: "other" });
  await context.run();
  assert.deepEqual(context.api.domains.map((item) => item.service), ["other", "other"]);
  assert.equal(context.api.routes.length, 1);
  const text = summary(context, CLOUDFLARE_CHECK_NAME);
  for (const line of ["foo.4rtofl.org が、定義と違う Worker", "hand.4rtofl.org が、定義にない", "gasho.app/x が、定義にない"]) assert.ok(text.includes(line), line);
});

test("照合: 許されていないバインディングを知らせる。lends にあれば、知らせない", async () => {
  const projects = (lends) => ({
    foo: { owners: ["alice"], d1: ["foo-db"], queues: ["foo-jobs"], workers: { foo: {} }, ...(lends ? { lends } : {}) },
    bar: { owners: ["bob"], workers: { bar: {} } },
  });
  const context = setup(projects());
  await context.run();
  const { api } = context;
  api.workers.get("bar").bindings = [
    { type: "d1", name: "DB", database_id: api.d1[0].uuid },
    { type: "service", name: "FOO", service: "foo" },
    { type: "durable_object_namespace", name: "OWN", class_name: "X" },
    { type: "d1", name: "GONE", database_id: "unknown-id" },
  ];
  api.queues[0].consumers = [{ script_name: "bar" }];
  assert.equal(await context.run("reconcile"), "ack");
  const text = context.github.issues[0].body;
  for (const line of ["へのバインディングがある", "D1 foo-db へのバインディング", "Worker foo へのバインディング", "相手の分からない D1", "キュー foo-jobs を受け取っている"]) {
    assert.ok(text.includes(line), line);
  }
  assert.equal(text.includes("unknown-id"), false);
  // 1時間ごとの照合では、コミットにチェックを付けない。同じ内容は、もう一度書かない。
  assert.equal(context.github.checkRuns.length, 2);
  await context.run("reconcile");
  assert.equal(context.github.issues.length, 1);
  assert.equal((context.github.comments.get(1) ?? []).length, 0);

  api.workers.get("bar").bindings.pop();
  context.merge(projects({ "d1/foo-db": ["bar"], "queues/foo-jobs": ["bar"], "workers/foo": ["bar"] }));
  await context.run();
  assert.equal(context.last(CLOUDFLARE_CHECK_NAME).conclusion, "success");
});

test("照合: 名前が変わった Worker を、定義に書かれるまで知らせ続ける", async () => {
  const context = setup(worker());
  await context.run();
  const { workers } = context.api;
  workers.set("renamed", workers.get("foo"));
  workers.delete("foo");
  for (let i = 0; i < 2; i += 1) {
    context.github.issues.length = 0;
    context.github.comments.clear();
    await context.run("reconcile");
    assert.ok(context.github.issues[0].body.includes("Worker foo の名前が、renamed に変わっている"));
  }
});

test("照合: 一覧を読み切れなければ、ないとは判断せずに、やり直す", async () => {
  const context = setup({ foo: { owners: ["alice"], d1: ["foo-db"] } });
  context.api.zones.pop();
  assert.deepEqual(await context.run("reconcile"), { delaySeconds: 60 });
  assert.equal(context.github.issues.length, 0);
  context.api.route = async () => new Response(JSON.stringify({ success: true, result: [], result_info: { total_count: 5 } }));
  await assert.rejects(context.data.reflect(context.dataEnv, "main1"), /読み切れなかった/);
});

test("タグ: 持ち主のタグだけを直し、ほかのタグは残す", async () => {
  const context = setup(worker());
  context.api.addWorker("foo", { tags: ["cf:service=x", "pami-owner:bob", "pami-project:bar"] });
  await context.run();
  assert.deepEqual(context.api.workers.get("foo").tags, ["cf:service=x", "pami-project:foo", "pami-owner:alice"]);
});

test("書き込む鍵は、役割の外のものを書かない", async () => {
  const context = setup({ ...build(), bar: { owners: ["alice"], d1: ["bar-db"], workers: { bar: {} } } }, { hostnames: { "foo.4rtofl.org": "foo" } });
  await context.run();
  // にせの Cloudflare は、役割の外の書き込みを 403 で断る。断られたものがなければ、成功になる。
  assert.equal(context.last(CLOUDFLARE_NAME).conclusion, "success");
  assert.equal(context.api.writes.some((line) => line.startsWith("read ")), false);
});

test("同時に呼ばれても、書き換える処理は 1つずつ進む", async () => {
  const context = setup(worker({ secrets: { A: 1, B: 1 } }));
  await context.run();
  const requests = await context.pending(1);
  const results = await Promise.all(requests.map((request) => context.submit(1, request.id, `v-${request.secret}`)));
  assert.deepEqual(results.map((result) => result.ok), [true, true]);
  assert.deepEqual(await context.pending(1), []);
  assert.deepEqual((await context.workers.placed(context.storage)).secrets, ["foo/A", "foo/B"]);
});
