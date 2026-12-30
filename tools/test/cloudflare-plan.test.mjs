import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CloudflareApi } from "../lib/cloudflare/api.mjs";
import { KINDS, namesOf, tokenSecrets } from "../lib/cloudflare/definitions.mjs";
import { stateFromInventory } from "../lib/cloudflare/inventory.mjs";
import { overview } from "../lib/cloudflare/overview.mjs";
import { desiredTokens, fixedTags, normalizeBindings } from "../lib/cloudflare/plan.mjs";
import { loadRepo } from "../lib/files.mjs";
import { loadDefinitions } from "../lib/repo.mjs";
import { cloudflareFiles, defaultFiles, makeRepo } from "./helpers.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const load = (projects, options) => {
  const { errors, model } = loadDefinitions(new Map(Object.entries(defaultFiles(cloudflareFiles(projects, options)))));
  assert.deepEqual(errors, []);
  return model.cloudflare;
};
// 定義のとおりにできている、名前だけの一覧。
function inventoryOf(cloudflare) {
  const all = (kind) => Object.values(cloudflare.projects).flatMap((project) => namesOf(project, kind));
  const projects = Object.values(cloudflare.projects);
  return {
    d1: all("d1"),
    kv: all("kv"),
    queues: all("queues").map((name) => ({ name, consumers: [] })),
    r2: all("r2"),
    vectorize: projects.flatMap((project) => Object.entries(project.vectorize).map(([name, config]) => ({ name, ...config }))),
    workers: Object.fromEntries(
      projects.flatMap((project) =>
        Object.entries(project.workers).map(([name, worker]) => [
          name,
          {
            tags: [],
            bindings: [],
            secrets: [...Object.keys(worker.secrets), ...Object.values(project.tokens).filter((item) => item.worker === name).flatMap(tokenSecrets)],
          },
        ]),
      ),
    ),
    custom_domains: Object.entries(cloudflare.hostnames).map(([hostname, worker]) => ({ hostname, worker })),
    routes: Object.entries(cloudflare.routes).map(([pattern, worker]) => ({ pattern, worker })),
    account_tokens: cloudflare.account.known_tokens,
    errors: {},
  };
}

test("取り込んだ定義: 定義のとおりの状態と比べると、することも、知らせることもない", () => {
  const { errors, model } = loadRepo(ROOT);
  assert.deepEqual(errors, []);
  const result = overview(model.cloudflare, stateFromInventory(inventoryOf(model.cloudflare)));
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.notices, []);
  // タグは、初めての反映で付ける。守るプロジェクトには付けない。
  assert.equal(result.tags.some((line) => line.includes("Worker pami")), false);
});

test("取り込んだ定義: 消すものも、つなぎ直すものも、発行するトークンもない", () => {
  const { cloudflare } = loadRepo(ROOT).model;
  assert.deepEqual(cloudflare.account.protected, ["pami"]);
  assert.equal(desiredTokens(cloudflare).size, 0);
  for (const project of Object.values(cloudflare.projects)) {
    assert.equal(project.owners, "all");
    for (const kind of KINDS) assert.deepEqual(project.removed[kind], []);
    for (const worker of Object.values(project.workers)) assert.equal(worker.build, null);
  }
});

test("一覧: 足りないもの、消すもの、定義にないものを出す", () => {
  const before = load({ foo: { owners: ["alice"], d1: ["foo-db"], workers: { foo: {} } } });
  const inventory = inventoryOf(before);
  inventory.r2.push("stray");
  const after = load({ foo: { owners: ["alice"], kv: ["foo-kv"], removed: { d1: ["foo-db"] }, workers: { foo: {} } } });
  const { actions, notices, tags } = overview(after, stateFromInventory(inventory));
  assert.deepEqual(actions, ["KV foo-kv を作る", "D1 foo-db を消す"]);
  assert.deepEqual(notices, ["R2 stray が、定義にない"]);
  assert.equal(tags.length, 1);
});

test("一覧: 読めなかったものがある一覧は、使わない", () => {
  assert.throws(() => stateFromInventory({ ...inventoryOf(load({})), errors: { d1: "403" } }), /読めなかった/);
});

test("コマンド: 一覧のファイルと比べて、書く", () => {
  const files = cloudflareFiles({ foo: { owners: ["alice"], d1: ["foo-db"] } });
  const root = makeRepo(files);
  const folder = mkdtempSync(join(tmpdir(), "pami-plan-"));
  try {
    const path = join(folder, "inventory.json");
    writeFileSync(path, JSON.stringify(inventoryOf(load({}))));
    const command = join(ROOT, "tools/cloudflare-plan.mjs");
    const output = execFileSync(process.execPath, [command, "--root", root, "--inventory", path], { encoding: "utf8" });
    assert.ok(output.includes("- D1 foo-db を作る"));
    // 鍵がなければ、呼ばずに終わる。
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" };
    const failed = spawnSync(process.execPath, [command, "--root", root], { encoding: "utf8", env });
    assert.equal(failed.status, 1);
    assert.ok(failed.stderr.includes("鍵がまだ置かれていない"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("タグ: 合っていれば、直さない", () => {
  const project = { owners: ["alice"] };
  assert.equal(fixedTags(["pami-owner:alice", "x", "pami-project:foo"], "foo", project), null);
  assert.deepEqual(fixedTags(["x"], "foo", { owners: "all" }), ["x", "pami-project:foo", "pami-owner:all"]);
});

test("バインディング: ID を名前にする。ほかのリソースを指さないものは除く", () => {
  const state = { d1: [{ name: "db", id: "1" }], kv: [{ name: "cache", id: "2" }] };
  const bindings = [
    { type: "d1", id: "1" },
    { type: "kv_namespace", namespace_id: "2" },
    { type: "r2_bucket", bucket_name: "files" },
    { type: "queue", queue_name: "jobs" },
    { type: "vectorize", index_name: "index" },
    { type: "workflow", script_name: "other" },
    { type: "durable_object_namespace", class_name: "Own" },
    { type: "secret_text", name: "KEY" },
    { type: "plain_text", text: "秘密" },
  ];
  assert.deepEqual(normalizeBindings(bindings, state), [
    { kind: "d1", target: "db" },
    { kind: "kv", target: "cache" },
    { kind: "r2", target: "files" },
    { kind: "queues", target: "jobs" },
    { kind: "vectorize", target: "index" },
    { kind: "workers", target: "other" },
  ]);
});

test("API: 誤りの文面に、応答の本文と ID を入れない", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ success: false, errors: [{ message: "secret-in-body" }] }), { status: 403 });
  const api = new CloudflareApi({ token: "t", accountId: "account-id", fetchImpl });
  await assert.rejects(api.workers(), (error) => error.status === 403 && !/secret-in-body|account-id/.test(error.message));
  const down = new CloudflareApi({ token: "t", accountId: "a", fetchImpl: async () => { throw new Error("https://secret-host"); } });
  await assert.rejects(down.workers(), (error) => error.status === 0 && !error.message.includes("secret-host"));
});
