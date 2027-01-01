import assert from "node:assert/strict";
import { test } from "node:test";
import { checkReport } from "../lib/report.mjs";
import { cloudflareFiles, defaultFiles, MEMBERS } from "./helpers.mjs";

const ID = Object.fromEntries(MEMBERS.map((member) => [member.name, member.github_id]));
const files = (projects, options, more = {}) =>
  new Map(Object.entries(defaultFiles(projects === null ? more : { ...cloudflareFiles(projects, options), ...more })));

// before から after への Pull Request を検査する。
function check(before, after, { by = "alice", main = before, more, options } = {}) {
  const from = files(before, options);
  const head = files(after, options, more);
  const rules = files(main, options);
  const changedPaths = [...new Set([...from.keys(), ...head.keys()])].filter((path) => from.get(path) !== head.get(path));
  return checkReport({ head, before: from, rules, changedPaths, applicantId: ID[by] ?? 99 });
}
const level = (...args) => {
  const report = check(...args);
  assert.equal(report.ok, true, report.lines.join("\n"));
  return [report.judgement.level, report.judgement.owners];
};
const error = (...args) => {
  const report = check(...args);
  assert.equal(report.ok, false, "検査が成功した");
  return report.lines.join("\n");
};
const own = (owners, rest = {}) => ({ foo: { owners, ...rest } });

test("レベル: 持ち主で決まる", () => {
  const change = (owners) => [own(owners), own(owners, { d1: ["foo-db"] })];
  assert.deepEqual(level(...change(["alice"])), [0, []]);
  assert.deepEqual(level(...change(["alice", "bob"])), [1, ["bob"]]);
  assert.deepEqual(level(...change(["bob", "carol"])), [1, ["bob", "carol"]]);
  assert.deepEqual(level(...change("all")), [2, []]);
});

test("レベル: 新しいプロジェクトは、Pull Request の中の持ち主で決まる", () => {
  assert.deepEqual(level({}, own(["alice"])), [0, []]);
  assert.deepEqual(level({}, own(["bob"])), [1, ["bob"]]);
  assert.deepEqual(level({}, own("all")), [2, []]);
  // メンバーでない人には、レベル0を当てない。
  assert.deepEqual(level({}, own(["alice"]), { by: "mallory" }), [1, ["alice"]]);
});

test("レベル: 持ち主の変更は、前と後を合わせて決める。全員が関わればレベル3", () => {
  assert.deepEqual(level(own(["bob"]), own(["alice"])), [1, ["bob"]]);
  assert.deepEqual(level(own(["alice"]), own(["alice", "carol"])), [1, ["carol"]]);
  assert.equal(level(own(["alice"]), own("all"))[0], 3);
  assert.equal(level(own("all"), own(["alice"]))[0], 3);
});

test("レベル: main の持ち主を使う。古いブランチの持ち主は信じない", () => {
  const before = own(["alice"]);
  const after = own(["alice"], { d1: ["foo-db"] });
  assert.deepEqual(level(before, after, { main: own(["bob"]) }), [1, ["bob"]]);
  assert.equal(level(before, after, { main: own("all") })[0], 3);
});

test("レベル: 全員のプロジェクトのリソースを消すのは、レベル3。自分だけのものなら、レベル0", () => {
  const remove = (owners) => [own(owners, { d1: ["foo-db"] }), own(owners, { removed: { d1: ["foo-db"] } })];
  assert.equal(level(...remove("all"))[0], 3);
  assert.deepEqual(level(...remove(["alice"])), [0, []]);
});

test("レベル: ファイルを消すときは、main の持ち主で決まる", () => {
  assert.deepEqual(level(own(["bob"]), {}), [1, ["bob"]]);
  assert.deepEqual(level(own("all"), {}), [2, []]);
});

test("レベル: ホスト名は 2、アカウントの決まりは 3", () => {
  const before = files(own(["alice"], { workers: { foo: {} } }));
  const at = (options) => {
    const head = files(own(["alice"], { workers: { foo: {} } }), options);
    const changedPaths = [...head.keys()].filter((path) => before.get(path) !== head.get(path));
    return checkReport({ head, before, changedPaths, applicantId: 1 }).judgement.level;
  };
  assert.equal(at({ hostnames: { "foo.4rtofl.org": "foo" } }), 2);
  assert.equal(at({ account: { max_deletions: 9 } }), 3);
});

test("消す: removed に移さずに消すと、失敗する", () => {
  assert.match(error(own(["alice"], { d1: ["foo-db"] }), own(["alice"])), /removed に移す/);
  assert.match(error(own(["alice"], { workers: { foo: {} } }), {}), /removed に移す/);
});

test("消す: 定義になかったものと、ほかのプロジェクトのものは、removed に書けない", () => {
  assert.match(error({}, own(["alice"], { removed: { d1: ["bobert"] } })), /定義になかった/);
  const bar = { owners: ["bob"], d1: ["bar-db"] };
  const text = error({ ...own(["alice"]), bar }, { ...own(["alice"], { removed: { d1: ["bar-db"] } }), bar: { owners: ["bob"] } });
  assert.match(text, /別のプロジェクトからは消せない/);
  assert.match(text, /移すことはできない/);
  assert.match(error(null, own(["alice"], { removed: { d1: ["foo-db"] } })), /定義になかった/);
});

test("移す: 別のプロジェクトに移す変更と、ファイルの名前の変更は、失敗する", () => {
  const before = { foo: { owners: "all", d1: ["foo-db"] } };
  assert.match(error(before, { foo: { owners: "all" }, "foo-x": { owners: ["alice"], d1: ["foo-db"] } }), /移すことはできない/);
  assert.match(error(before, { "foo-x": { owners: ["alice"], d1: ["foo-db"] } }), /移すことはできない/);
});

test("名前: 新しく足す名前は、プロジェクトの名前で始める。初めての取り込みには当てない", () => {
  assert.match(error(own(["alice"]), own(["alice"], { d1: ["other"] })), /で始まる名前/);
  assert.match(error(own(["alice"]), own(["alice"], { d1: ["foobar"] })), /で始まる名前/);
  assert.equal(check(null, own(["alice"], { d1: ["other"] })).ok, true);
  assert.equal(check(own(["alice"], { d1: ["other"] }), own(["alice"], { d1: ["foo", "other"] })).ok, true);
});

const secret = (owners, generation) => own(owners, { workers: { foo: generation === undefined ? {} : { secrets: { KEY: generation } } } });

test("世代番号: 1 から始め、1つずつ増やす", () => {
  assert.match(error(secret(["alice"]), secret(["alice"], 2)), /1 にする/);
  assert.match(error(secret(["alice"], 1), secret(["alice"], 3)), /1つずつ/);
  assert.match(error(secret(["alice"], 2), secret(["alice"], 1)), /1つずつ/);
  assert.equal(check(secret(["alice"], 1), secret(["alice"], 2)).ok, true);
});

test("世代番号: 変えられるのは、main の持ち主だけ。全員のプロジェクトでは、どのメンバーも", () => {
  assert.match(error(secret(["bob"], 1), secret(["bob"], 2)), /持ち主しか/);
  // 同じ Pull Request で、自分を持ち主に足しても、だめである。
  assert.match(error(secret(["bob"], 1), secret(["alice", "bob"], 2)), /持ち主しか/);
  assert.equal(check(secret("all", 1), secret("all", 2)).ok, true);
  assert.match(error(secret("all", 1), secret("all", 2), { by: "mallory" }), /持ち主しか/);
  // 消すのは、承認があれば、ほかのメンバーもできる。
  assert.deepEqual(level(secret(["bob"], 1), secret(["bob"])), [1, ["bob"]]);

});

test("ビルド: つなげるのは、main の持ち主だけ。つなぐ変更は、持ち主にかかわらずレベル3", () => {
  const build = (owners, value) => own(owners, { repository: { id: 1, name: "4rtofl/foo" }, workers: { foo: value ? { build: value } : {} } });
  const value = { config: "wrangler.jsonc", root: "/" };
  assert.match(error(build(["bob"]), build(["bob"], value)), /持ち主しか/);
  assert.equal(check(build(["bob"]), build(["bob"], value), { by: "bob" }).ok, true);
  assert.deepEqual(level(build(["alice"]), build(["alice"], value)), [3, []]);
  assert.deepEqual(level(own(["alice"]), build(["alice"])), [3, []], "リポジトリを足すだけでも、レベル3");
  const lines = check(build(["alice"]), build(["alice"], value)).lines.join("\n");
  assert.ok(lines.includes("Worker foo を Workers Builds につなぐ"));
  // 設定を変えるのと、外すのは、承認があれば、ほかのメンバーもできる。
  assert.deepEqual(level(build(["bob"], value), build(["bob"], { ...value, root: "/web" })), [1, ["bob"]]);
  assert.deepEqual(level(build(["bob"], value), build(["bob"])), [1, ["bob"]]);
});

const view = (owners, names) => own(owners, { workers: { foo: { view: names } } });

test("閲覧用のトークン: 足すのと増やすのは本人だけ。消すのは、本人と持ち主", () => {
  assert.deepEqual(level(view(["bob"], {}), view(["bob"], { alice: 1 })), [1, ["bob"]]);
  assert.match(error(view(["alice"], {}), view(["alice"], { bob: 1 })), /本人しか/);
  assert.match(error(view(["alice"], { bob: 1 }), view(["alice"], { bob: 2 })), /本人しか/);
  assert.equal(check(view(["alice"], { bob: 1 }), view(["alice"], {})).ok, true);
  assert.equal(check(view(["bob"], { alice: 1 }), view(["bob"], {})).ok, true);
  assert.match(error(view(["bob"], { carol: 1 }), view(["bob"], {})), /本人か、プロジェクトの持ち主/);
});

test("閲覧用のトークン: メンバーでなくなる人の分は、同じ Pull Request で誰でも消せる", () => {
  const more = {
    "members.json": { members: MEMBERS.slice(0, 2) },
    "mail/members/carol.json": null,
    "mail/revocations.json": { admin: 0, alice: 0, bob: 0 },
  };
  assert.equal(check(view(["bob"], { carol: 1 }), view(["bob"], {}), { more }).ok, true);
});

const token = (change = {}) =>
  own(["alice"], {
    r2: ["foo-a", "foo-b"],
    workers: { foo: {} },
    tokens: { files: { access: "read", bucket: "foo-a", generation: 1, secret: "R2", worker: "foo", ...change } },
  });

test("R2 用のトークン: 内容を変えるときは、世代番号も増やす", () => {
  assert.match(error(token(), token({ access: "write" })), /1 つ増やす/);
  assert.equal(check(token(), token({ access: "write", generation: 2 })).ok, true);
  assert.match(error(token(), token({ generation: 2 }), { by: "bob" }), /持ち主しか/);
});

test("Vectorize の設定は、変えられない", () => {
  const at = (dimensions) => own(["alice"], { vectorize: { "foo-index": { dimensions, metric: "cosine" } } });
  assert.match(error(at(768), at(1024)), /変えられない/);
});

test("操作の一覧: 種類と名前を書く", () => {
  const text = check(own(["alice"], { d1: ["foo-db"], workers: { foo: { secrets: { OLD: 1 } } } }), own(["alice"], {
    kv: ["foo-cache"],
    lends: { "workers/foo": ["bar"] },
    removed: { d1: ["foo-db"] },
    workers: { foo: { secrets: { KEY: 1 }, view: { alice: 1 } } },
  }), { }).lines.join("\n");
  assert.match(text, /bar」がない/);
  const ok = check(
    { ...own(["alice"], { d1: ["foo-db"], workers: { foo: { secrets: { OLD: 1 } } } }), bar: { owners: "all" } },
    { ...own(["alice"], { kv: ["foo-cache"], lends: { "workers/foo": ["bar"] }, removed: { d1: ["foo-db"] }, workers: { foo: { secrets: { KEY: 1 }, view: { alice: 1 } } } }), bar: { owners: "all" } },
  ).lines.join("\n");
  for (const line of ["KV foo-cache の追加", "D1 foo-db を消す", "シークレット KEY の追加", "シークレット OLD の削除", "閲覧用のトークンを、alice に発行", "workers/foo を、プロジェクト bar に使わせる"]) {
    assert.ok(ok.includes(line), line);
  }
});

test("申請者が分からない手元の検査では、人に関わる検査をしない", () => {
  const report = checkReport({ head: files(secret(["bob"], 2)), before: files(secret(["bob"], 1)) });
  assert.equal(report.ok, true, report.lines.join("\n"));
});
