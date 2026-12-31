import assert from "node:assert/strict";
import { test } from "node:test";
import { box, defaultFiles, FakeClient } from "../../tools/test/helpers.mjs";
import { createGateway } from "../src/gateway.mjs";
import { createRegistrar, EXPIRE_MS, NOTICE_MS, passwordProblem, REQUEST_MS, RETRY_MS } from "../src/register.mjs";
import { FakeGitHub, KEYS, REPO } from "./fake-github.mjs";
import { guarded, keyFor } from "./keys.mjs";

const DOMAIN = "4rtofl.org";
const ADMIN = `admin@${DOMAIN}`;
const GOOD = "correct-horse-battery-staple-42";
const inbox = () => ({ memo: "pami:inbox", forwarding: { addresses: [], keep: true }, password: "initial-random-password-0000000000" });

// Durable Object の保存領域の代わり。
class FakeStorage {
  constructor() {
    this.values = new Map();
    this.alarm = null;
  }
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    this.values.set(key, structuredClone(value));
  }
  async setAlarm(time) {
    this.alarm = time;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

// にせの GitHub とにせのエックスサーバーをつないだ、受付の Worker と登録用の Worker を作る。
function setup({ files = {}, keys = true } = {}) {
  const github = new FakeGitHub();
  github.commits.set("main1", defaultFiles(files));
  github.branches.set("main", "main1");
  const xserver = new FakeClient({ [ADMIN]: inbox(), [`alice@${DOMAIN}`]: inbox(), [`bob@${DOMAIN}`]: inbox(), [`carol@${DOMAIN}`]: inbox() });
  const gatewayEnv = { GITHUB_REPOSITORY: REPO, GITHUB_APP_ID: "123", GITHUB_APP_PRIVATE_KEY: KEYS.privateKey };
  const gateway = createGateway({ fetch: github.fetch });
  const notices = [];
  const env = {
    NOTICES: { send: async (body) => notices.push(structuredClone(body)) },
    KEY_TO_PAMI: keyFor("pami-mail-register", "pami"),
    PAMI: guarded(keyFor("pami-mail-register", "pami"), {
      definitions: () => gateway.definitions(gatewayEnv),
      applicant: (request) => gateway.applicant(gatewayEnv, structuredClone(request)),
      report: (result) => gateway.report(gatewayEnv, structuredClone(result)),
    }),
    ...(keys ? { XSERVER_API_KEY: "key", XSERVER_SERVER_NAME: "server" } : {}),
  };
  const clock = { now: 1_000_000 };
  const registrar = createRegistrar({ xserver: () => xserver, now: () => clock.now });
  const storage = new FakeStorage();
  // main に、新しい定義を入れる。pull は、その変更を入れた Pull Request を出した人の ID。
  let count = 1;
  const merge = (next, { path, pull } = {}) => {
    count += 1;
    const sha = `main${count}`;
    github.commits.set(sha, defaultFiles(next));
    github.branches.set("main", sha);
    if (path) {
      github.history.set(path, [sha, ...(github.history.get(path) ?? [])]);
      if (pull) github.commitPulls.set(sha, [{ number: count, merged_at: "2026-12-27T00:00:00Z", base: { ref: "main" }, user: { id: pull } }]);
    }
    return sha;
  };
  const passwordOf = (address) => xserver.accounts.get(address).password;
  const state = () => storage.values.get("state");
  return { github, xserver, env, clock, registrar, storage, merge, passwordOf, state, notices };
}
const everything = (context) => JSON.stringify([context.github.checkRuns, context.github.issues, [...context.github.comments], [...context.storage.values]]);

test("何も変わっていなければ、何もしない", async () => {
  const context = setup();
  assert.equal(await context.registrar.sync(context.storage, context.env), false);
  assert.deepEqual(context.xserver.calls, []);
  assert.equal(context.github.checkRuns.length, 0);
});

test("失効: 世代番号が増えた受信箱のパスワードを、乱数に変える。1 回だけ", async () => {
  const context = setup();
  const before = context.passwordOf(`bob@${DOMAIN}`);
  const sha = context.merge({ "mail/revocations.json": { admin: 0, alice: 0, bob: 1, carol: 0 } });
  assert.equal(await context.registrar.sync(context.storage, context.env), false);
  assert.deepEqual(context.xserver.calls, [["password", `bob@${DOMAIN}`]]);
  assert.notEqual(context.passwordOf(`bob@${DOMAIN}`), before);
  const run = context.github.checkRuns[0];
  assert.deepEqual([run.name, run.head_sha, run.conclusion], ["パスワードの申請", sha, "success"]);
  assert.ok(run.output.summary.includes("- bob の受信箱のパスワードを失効させた"));

  // 同じ合図がもう一度届いても、もう一度は変えない。
  assert.equal(await context.registrar.sync(context.storage, context.env), false);
  assert.equal(context.xserver.calls.length, 1);
  assert.equal(context.github.checkRuns.length, 1);
});

test("失効: 失敗したら、やり直す。最後の試みで、Issue に書く", async () => {
  const context = setup();
  context.merge({ "mail/revocations.json": { admin: 0, alice: 0, bob: 1, carol: 0 }, "mail/members/bob.json": box({ password_generation: 1 }) });
  context.xserver.broken.add("パスワードの変更");
  assert.equal(await context.registrar.sync(context.storage, context.env, 1), true);
  assert.equal(context.github.issues.length, 0);
  // 失効が済むまでは、同じ受信箱の申請を受け付けない。
  assert.deepEqual(await context.registrar.pending(context.storage, context.env, 2), []);
  assert.equal(await context.registrar.sync(context.storage, context.env, 3), false);
  assert.equal(context.github.issues.length, 1);

  context.xserver.broken.clear();
  assert.equal(await context.registrar.sync(context.storage, context.env, 1), false);
  assert.equal((await context.registrar.pending(context.storage, context.env, 2)).length, 1);
});

test("メンバーのパスワード: 世代番号が増えたら、本人の申請として受け付ける", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  await context.registrar.sync(context.storage, context.env);
  assert.deepEqual(context.xserver.calls, [], "受け付けただけでは、パスワードを変えない");
  assert.deepEqual(await context.registrar.pending(context.storage, context.env, 2), [
    { inbox: "bob", kind: "set", generation: 1, expiresAt: context.clock.now + REQUEST_MS },
  ]);
  // ほかのメンバーには、見えない。使えない。
  assert.deepEqual(await context.registrar.pending(context.storage, context.env, 1), []);
  assert.deepEqual(await context.registrar.submitPassword(context.storage, context.env, 1, GOOD), { ok: false, reason: "受け付けている申請がない" });
  assert.deepEqual(context.xserver.calls, []);
});

test("メンバーのパスワード: 本人が入力した値を設定する。申請は 1 回しか使えない", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  await context.registrar.sync(context.storage, context.env);
  assert.deepEqual(await context.registrar.submitPassword(context.storage, context.env, 2, GOOD), { ok: true, inbox: "bob" });
  assert.equal(context.passwordOf(`bob@${DOMAIN}`), GOOD);
  assert.deepEqual(await context.registrar.submitPassword(context.storage, context.env, 2, `${GOOD}x`), { ok: false, reason: "受け付けている申請がない" });
  assert.equal(context.passwordOf(`bob@${DOMAIN}`), GOOD);
  assert.ok(!everything(context).includes(GOOD), "パスワードの値を、どこにも残さない");
});

test("メンバーのパスワード: 使えない値は断る。申請は残る", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  await context.registrar.sync(context.storage, context.env);
  for (const bad of ["short", "x".repeat(46), "has space in the password", "日本語のパスワードは使えません1234", 12345678901234567890]) {
    assert.equal((await context.registrar.submitPassword(context.storage, context.env, 2, bad)).ok, false);
  }
  assert.deepEqual(context.xserver.calls, []);
  context.xserver.broken.add("パスワードの変更");
  const failed = await context.registrar.submitPassword(context.storage, context.env, 2, GOOD);
  assert.equal(failed.ok, false);
  assert.ok(!failed.reason.includes(GOOD));
  context.xserver.broken.clear();
  assert.equal((await context.registrar.submitPassword(context.storage, context.env, 2, GOOD)).ok, true);
  assert.equal(passwordProblem(GOOD), null);
});

test("受け付けた申請を、PamiBot に知らせる。知らせるのは、申請者の ID だけ", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }), "mail/admin.json": box({ password_generation: 1 }) }, { path: "mail/admin.json", pull: 3 });
  await context.registrar.sync(context.storage, context.env);
  assert.deepEqual(context.notices, [{ type: "request", githubId: 3 }, { type: "request", githubId: 2 }]);
  assert.ok(context.github.checkRuns[0].output.summary.includes("/pami"));
  // 同じ合図がもう一度届いても、もう一度は知らせない。
  await context.registrar.sync(context.storage, context.env);
  assert.equal(context.notices.length, 2);

  // 失効だけのときと、受け付けなかったときは、知らせない。
  const revoke = setup();
  revoke.merge({ "mail/revocations.json": { admin: 0, alice: 0, bob: 1, carol: 0 } });
  await revoke.registrar.sync(revoke.storage, revoke.env);
  assert.deepEqual(revoke.notices, []);
  assert.ok(!revoke.github.checkRuns[0].output.summary.includes("/pami"));
});

test("PamiBot に知らせられなくても、申請は受け付ける", async () => {
  const context = setup();
  context.env.NOTICES.send = async () => {
    throw new Error("queue down");
  };
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  assert.equal(await context.registrar.sync(context.storage, context.env), false);
  assert.equal((await context.registrar.pending(context.storage, context.env, 2)).length, 1);
  // キューをつないでいないときも同じ。
  const bare = setup();
  delete bare.env.NOTICES;
  bare.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  await bare.registrar.sync(bare.storage, bare.env);
  assert.equal((await bare.registrar.pending(bare.storage, bare.env, 2)).length, 1);
});

test("申請は、24 時間で無効になる", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) });
  await context.registrar.sync(context.storage, context.env);
  context.clock.now += REQUEST_MS;
  assert.deepEqual(await context.registrar.pending(context.storage, context.env, 2), []);
  assert.equal((await context.registrar.submitPassword(context.storage, context.env, 2, GOOD)).ok, false);
});

// admin の世代番号を増やす Pull Request を、main に入れる。
function requestAdmin(context, pull = 1, generation = 1) {
  context.merge({ "mail/admin.json": box({ password_generation: generation }) }, { path: "mail/admin.json", pull });
  return context.registrar.sync(context.storage, context.env);
}

test("admin のパスワード: 申請者は、世代番号を増やした Pull Request を出した人", async () => {
  const context = setup();
  await requestAdmin(context, 3);
  assert.deepEqual((await context.registrar.pending(context.storage, context.env, 3)).map((item) => item.kind), ["issue"]);
  assert.deepEqual(await context.registrar.pending(context.storage, context.env, 1), []);
  assert.deepEqual(await context.registrar.issueAdmin(context.storage, context.env, 1), { ok: false, reason: "受け付けている申請がない" });
  assert.deepEqual(context.xserver.calls, []);
});

test("admin のパスワード: あとから同じファイルが変わっても、申請者は変わらない", async () => {
  const context = setup();
  context.merge({ "mail/admin.json": box({ password_generation: 1 }) }, { path: "mail/admin.json", pull: 3 });
  // 世代番号を変えない変更（エイリアスの追加）が、別の人の Pull Request で入る。
  context.merge({ "mail/admin.json": box({ aliases: ["discord"], password_generation: 1 }) }, { path: "mail/admin.json", pull: 2 });
  await context.registrar.sync(context.storage, context.env);
  assert.equal((await context.registrar.pending(context.storage, context.env, 3)).length, 1);
  assert.equal((await context.registrar.pending(context.storage, context.env, 2)).length, 0);
});

test("admin のパスワード: Pull Request を通っていない変更と、メンバー以外の申請は受け付けない", async () => {
  const direct = setup();
  direct.merge({ "mail/admin.json": box({ password_generation: 1 }) }, { path: "mail/admin.json" });
  await direct.registrar.sync(direct.storage, direct.env);
  const outsider = setup();
  await requestAdmin(outsider, 99);
  for (const context of [direct, outsider]) {
    assert.equal(context.state().pending.admin, undefined);
    assert.ok(context.github.checkRuns[0].output.summary.includes("受け付けなかった"));
    // 同じ世代番号は、もう受け付けない。使うには、もう一度申請する。
    assert.equal(await context.registrar.sync(context.storage, context.env), false);
  }
});

test("admin のパスワード: 乱数を発行し、15 分後に乱数に変える。値は残さない", async () => {
  const context = setup();
  await requestAdmin(context);
  const issued = await context.registrar.issueAdmin(context.storage, context.env, 1);
  assert.equal(issued.ok, true);
  assert.equal(issued.expiresAt, context.clock.now + EXPIRE_MS);
  assert.equal(context.passwordOf(ADMIN), issued.password);
  assert.equal(context.storage.alarm, context.clock.now + EXPIRE_MS);
  assert.ok(!everything(context).includes(issued.password), "パスワードの値を、どこにも残さない");
  // 同じ申請では、もう一度は発行できない。
  assert.equal((await context.registrar.issueAdmin(context.storage, context.env, 1)).ok, false);

  // 15 分たつ前に起こされても、何もしない。
  context.clock.now += EXPIRE_MS - 1;
  await context.registrar.alarm(context.storage, context.env);
  assert.equal(context.passwordOf(ADMIN), issued.password);
  assert.equal(context.storage.alarm, context.clock.now + 1);

  context.clock.now += 1;
  await context.registrar.alarm(context.storage, context.env);
  assert.notEqual(context.passwordOf(ADMIN), issued.password);
  assert.equal(context.state().issued, null);
  assert.equal(context.github.issues.length, 0);
});

test("admin のパスワード: 失効に失敗したら、成功するまでやり直す。20 分たったら知らせる", async () => {
  const context = setup();
  await requestAdmin(context);
  const issued = await context.registrar.issueAdmin(context.storage, context.env, 1);
  context.xserver.broken.add("パスワードの変更");
  context.clock.now += EXPIRE_MS;
  await context.registrar.alarm(context.storage, context.env);
  assert.equal(context.storage.alarm, context.clock.now + RETRY_MS);
  assert.equal(context.github.issues.length, 0);
  assert.equal(await context.registrar.adminOverdue(context.storage), false);

  context.clock.now += NOTICE_MS - EXPIRE_MS;
  await context.registrar.alarm(context.storage, context.env);
  await context.registrar.alarm(context.storage, context.env);
  assert.equal(context.github.issues.length, 1, "知らせるのは 1 回だけ");
  assert.deepEqual(context.notices.filter((item) => item.type === "alert"), [{ type: "alert", kind: "admin-expire" }]);
  assert.ok(context.github.issues[0].body.includes("20 分たっても"));
  assert.equal(context.passwordOf(ADMIN), issued.password);
  assert.equal(await context.registrar.adminOverdue(context.storage), true);

  context.xserver.broken.clear();
  await context.registrar.alarm(context.storage, context.env);
  assert.notEqual(context.passwordOf(ADMIN), issued.password);
  assert.equal(context.state().issued, null);
  assert.equal(await context.registrar.adminOverdue(context.storage), false);
});

test("admin のパスワード: 失効のときに、足された転送先を消して知らせる", async () => {
  const context = setup();
  await requestAdmin(context);
  await context.registrar.issueAdmin(context.storage, context.env, 1);
  context.xserver.accounts.get(ADMIN).forwarding = { addresses: ["someone@outside.example"], keep: true };
  context.clock.now += EXPIRE_MS;
  await context.registrar.alarm(context.storage, context.env);
  assert.deepEqual(context.xserver.accounts.get(ADMIN).forwarding, { addresses: [], keep: true });
  assert.equal(context.github.issues.length, 1);
  assert.ok(!context.github.issues[0].body.includes("outside.example"), "転送先のアドレスを、Issue に書かない");
});

test("admin のパスワード: 15 分の間に別のメンバーが発行を受けると、前のパスワードは使えなくなる", async () => {
  const context = setup();
  await requestAdmin(context, 1, 1);
  const first = await context.registrar.issueAdmin(context.storage, context.env, 1);
  context.clock.now += 5 * 60 * 1000;
  await requestAdmin(context, 2, 2);
  const second = await context.registrar.issueAdmin(context.storage, context.env, 2);
  assert.equal(second.ok, true);
  assert.notEqual(context.passwordOf(ADMIN), first.password);
  assert.equal(context.storage.alarm, context.clock.now + EXPIRE_MS);
});

test("admin のパスワード: 発行に失敗したら、申請は残り、前の発行の失効の予定に戻す", async () => {
  const context = setup();
  await requestAdmin(context, 1, 1);
  const first = await context.registrar.issueAdmin(context.storage, context.env, 1);
  const firstExpiry = context.storage.alarm;
  context.clock.now += 5 * 60 * 1000;
  await requestAdmin(context, 2, 2);
  context.xserver.broken.add("パスワードの変更");
  assert.equal((await context.registrar.issueAdmin(context.storage, context.env, 2)).ok, false);
  assert.equal(context.passwordOf(ADMIN), first.password);
  assert.equal(context.storage.alarm, firstExpiry, "前に発行したパスワードが、予定より長く残らない");
  context.xserver.broken.clear();
  assert.equal((await context.registrar.issueAdmin(context.storage, context.env, 2)).ok, true);

  // 前の発行がないときは、失効の予定を消す。
  const fresh = setup();
  await requestAdmin(fresh);
  fresh.xserver.broken.add("パスワードの変更");
  assert.equal((await fresh.registrar.issueAdmin(fresh.storage, fresh.env, 1)).ok, false);
  assert.equal(fresh.storage.alarm, null);
  assert.equal(fresh.state().issued, null);
});

test("失効は、受け付けた申請と、発行したパスワードも使えなくする", async () => {
  const context = setup();
  await requestAdmin(context);
  const issued = await context.registrar.issueAdmin(context.storage, context.env, 1);
  context.merge(
    { "mail/admin.json": box({ password_generation: 1 }), "mail/revocations.json": { admin: 1, alice: 0, bob: 0, carol: 0 } },
  );
  await context.registrar.sync(context.storage, context.env);
  assert.notEqual(context.passwordOf(ADMIN), issued.password);
  assert.equal(context.state().issued, null);
  assert.equal(context.storage.alarm, null);
});

test("定義に誤りがあるときと、鍵がないときは、パスワードに触らない", async () => {
  const broken = setup();
  broken.merge({ "mail/revocations.json": { admin: 5 } });
  assert.equal(await broken.registrar.sync(broken.storage, broken.env), false);
  assert.deepEqual(broken.xserver.calls, []);

  const noKeys = setup({ keys: false });
  noKeys.merge({ "mail/revocations.json": { admin: 0, alice: 0, bob: 1, carol: 0 } });
  assert.equal(await noKeys.registrar.sync(noKeys.storage, noKeys.env, 1), true);
  assert.deepEqual(noKeys.xserver.calls, []);
  assert.equal(noKeys.github.checkRuns[0].conclusion, "failure");
});

test("受付の Worker は、決まったファイル以外の申請者を調べない", async () => {
  const context = setup();
  context.merge({ "mail/members/bob.json": box({ password_generation: 1 }) }, { path: "mail/members/bob.json", pull: 2 });
  assert.equal(await context.env.PAMI.applicant({ path: "mail/members/bob.json", generation: 1 }, context.env.KEY_TO_PAMI), null);
  assert.equal(await context.env.PAMI.applicant({ path: "mail/admin.json", generation: "1" }, context.env.KEY_TO_PAMI), null);
  assert.equal(await context.env.PAMI.applicant(null, context.env.KEY_TO_PAMI), null);
});
