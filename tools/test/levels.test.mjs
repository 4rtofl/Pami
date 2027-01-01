import assert from "node:assert/strict";
import { test } from "node:test";
import { isApproved, judge } from "../lib/levels.mjs";
import { LEVELS, MEMBERS } from "./helpers.mjs";

const run = (paths, applicantId = 1) => judge(paths, applicantId, LEVELS, MEMBERS);

test("自分のファイルはレベル0", () => {
  const result = run(["mail/members/alice.json"]);
  assert.equal(result.level, 0);
  assert.deepEqual(result.owners, []);
});

test("ほかのメンバーのファイルはレベル1で、承認者はそのメンバー", () => {
  const result = run(["mail/members/bob.json"]);
  assert.equal(result.level, 1);
  assert.deepEqual(result.owners, ["bob"]);
});

test("ほかのメンバーから自分へ移すと、レベル1で、承認者は前の持ち主", () => {
  const result = run(["mail/members/bob.json", "mail/members/alice.json"]);
  assert.equal(result.level, 1);
  assert.deepEqual(result.owners, ["bob"]);
});

test("ほかのメンバー2人のファイルは、2人とも承認者", () => {
  assert.deepEqual(run(["mail/members/bob.json", "mail/members/carol.json"]).owners, ["bob", "carol"]);
});

test("共有のファイルはレベル2", () => {
  const result = run(["mail/subdomains.json"]);
  assert.equal(result.level, 2);
  assert.equal(result.anyOne, true);
});

test("admin のファイルと失効はレベル3", () => {
  assert.equal(run(["mail/admin.json", "mail/members/alice.json"]).level, 3);
  assert.equal(run(["mail/revocations.json"]).level, 3);
  assert.deepEqual(run(["mail/admin.json"]).allOthers, ["bob", "carol"]);
});

test("規則のないファイルはレベル3", () => {
  for (const path of ["levels.json", "tools/check.mjs", ".github/workflows/apply.yml", "mail/new.json"]) {
    assert.equal(run([path]).level, 3, path);
  }
});

test("仕様書はレベル2、承認のレベルの文書はレベル3", () => {
  assert.equal(run(["docs/email.md"]).level, 2);
  assert.equal(run(["docs/approval.md"]).level, 3);
});

test("一覧にいない人は、自分の名前のファイルでもレベル3", () => {
  assert.equal(run(["mail/members/mallory.json"], 99).level, 3);
  assert.equal(run(["mail/members/alice.json"], 99).level, 1);
});

test("一覧にない名前のファイルと、深い場所のファイルはレベル3", () => {
  assert.equal(run(["mail/members/mallory.json"]).level, 3);
  assert.equal(run(["mail/members/alice/x.json"]).level, 3);
  assert.equal(run(["a/b/members/alice.json"]).level, 3);
});

test("名前に正規表現の記号があっても、文字として扱う", () => {
  const members = [...MEMBERS, { github_id: 4, name: "a.b" }];
  assert.equal(judge(["mail/members/aXb.json"], 4, LEVELS, members).level, 3);
});

test("レベル1は、持ち主本人の承認でだけ通る", () => {
  const judgement = run(["mail/members/bob.json"]);
  assert.equal(isApproved(judgement, ["carol"], "alice"), false);
  assert.equal(isApproved(judgement, ["bob"], "alice"), true);
});

test("レベル2に持ち主の指定があれば、持ち主の承認が要る", () => {
  const judgement = run(["mail/subdomains.json", "mail/members/bob.json"]);
  assert.equal(judgement.level, 2);
  assert.equal(isApproved(judgement, ["carol"], "alice"), false);
  assert.equal(isApproved(judgement, ["bob"], "alice"), true);
});

test("レベル2は、申請者以外の誰か1人で通る。申請者の承認は数えない", () => {
  const judgement = run(["mail/subdomains.json"]);
  assert.equal(isApproved(judgement, ["alice"], "alice"), false);
  assert.equal(isApproved(judgement, ["carol"], "alice"), true);
});

test("レベル3は、申請者以外の全員で通る", () => {
  const judgement = run(["mail/admin.json"]);
  assert.equal(isApproved(judgement, ["bob"], "alice"), false);
  assert.equal(isApproved(judgement, ["bob", "carol"], "alice"), true);
});

test("レベル0は、承認なしで通る", () => {
  assert.equal(isApproved(run(["mail/members/alice.json"]), [], "alice"), true);
});

test("持ち主で決める規則: ファイルが読めないか、形が合わなければレベル3", () => {
  const path = "cloudflare/projects/foo.json";
  const text = (value) => JSON.stringify(value, null, 2) + "\n";
  const at = (main, head) =>
    judge([path], 1, LEVELS, MEMBERS, {
      main: new Map(main === undefined ? [] : [[path, main]]),
      head: new Map(head === undefined ? [] : [[path, head]]),
    }).level;
  const good = text({ owners: ["alice"] });
  assert.equal(at(good, good), 0);
  assert.equal(at(undefined, undefined), 3);
  for (const bad of [null, "{", '{"owners":["alice"]}', text([]), text({}), text({ owners: [] }), text({ owners: "alice" }), text({ owners: ["mallory"] }), text({ owners: ["alice"], removed: [] })]) {
    assert.equal(at(bad, good), 3, String(bad));
    assert.equal(at(good, bad), 3, String(bad));
  }
  // 中身を渡さなければ、レベル3になる。
  assert.equal(judge([path], 1, LEVELS, MEMBERS).level, 3);
});

test("持ち主で決める規則: ほかのファイルと合わせて、いちばん高いレベルになる", () => {
  const path = "cloudflare/projects/foo.json";
  const main = new Map([[path, JSON.stringify({ owners: ["alice", "bob"] }, null, 2) + "\n"]]);
  const judgement = judge([path, "mail/subdomains.json"], 1, LEVELS, MEMBERS, { main, head: main });
  assert.deepEqual([judgement.level, judgement.owners], [2, ["bob"]]);
  assert.equal(isApproved(judgement, ["carol"], "alice"), false);
  assert.equal(isApproved(judgement, ["bob"], "alice"), true);
});

test("持ち主で決める規則: Workers Builds につなぐ変更は、持ち主にかかわらずレベル3", () => {
  const path = "cloudflare/projects/foo.json";
  const text = (value) => JSON.stringify(value, null, 2) + "\n";
  const at = (main, head, applicantId = 1) =>
    judge([path], applicantId, LEVELS, MEMBERS, {
      main: new Map(main === undefined ? [] : [[path, text(main)]]),
      head: new Map(head === undefined ? [] : [[path, text(head)]]),
    });
  const repository = { id: 1, name: "4rtofl/foo" };
  const build = { config: "wrangler.jsonc", root: "/" };
  const plain = { owners: ["alice"], workers: { foo: {} } };
  const linked = { owners: ["alice"], repository, workers: { foo: {} } };
  const built = { owners: ["alice"], repository, workers: { foo: { build } } };

  // リポジトリを足す、変える。
  assert.equal(at(plain, linked).level, 3);
  assert.equal(at(linked, { ...linked, repository: { id: 2, name: "4rtofl/bar" } }).level, 3);
  assert.equal(at(linked, { ...linked, repository: { id: 1, name: "4rtofl/renamed" } }).level, 3);
  // Worker に build を足す。新しい Worker でも、新しいファイルでも同じ。
  assert.equal(at(linked, built).level, 3);
  assert.equal(at(built, { ...built, workers: { bar: { build }, foo: { build } } }).level, 3);
  assert.equal(at(undefined, built).level, 3);
  assert.equal(at(undefined, linked).level, 3);
  // 全員が持つプロジェクトでも、誰か1人の承認では通らない。
  const shared = { owners: "all", repository, workers: { foo: {} } };
  const judgement = at(shared, { ...shared, workers: { foo: { build } } });
  assert.equal(judgement.level, 3);
  assert.equal(isApproved(judgement, ["bob"], "alice"), false);
  assert.equal(isApproved(judgement, ["bob", "carol"], "alice"), true);

  // つなぐ先を変えない変更は、持ち主で決まる。
  assert.equal(at(built, built).level, 0);
  assert.equal(at(built, { ...built, workers: { foo: { build: { config: "wrangler.jsonc", root: "/worker" } } } }).level, 0);
  assert.equal(at(built, { ...built, workers: { foo: { build, secrets: { KEY: 1 } } } }).level, 0);
  // 外す変更と、リポジトリの記載を消す変更も、持ち主で決まる。
  assert.equal(at(built, linked).level, 0);
  assert.equal(at(linked, plain).level, 0);
  assert.equal(at(built, undefined).level, 0);
  assert.equal(at(shared, { ...shared, workers: { bar: {}, foo: {} } }).level, 2);

  // 形が合わなければ、レベル3。
  for (const bad of [{ owners: ["alice"], repository: "4rtofl/foo" }, { owners: ["alice"], workers: [] }, { owners: ["alice"], workers: { foo: null } }]) {
    assert.equal(at(plain, bad).level, 3, JSON.stringify(bad));
    assert.equal(at(bad, plain).level, 3, JSON.stringify(bad));
  }
});
