// Worker どうしの呼び出しで、呼び出し元を確かめることのテスト。入り口（index.mjs）を、そのまま読み込んで確かめる。

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test } from "node:test";
import { keyTo, MIN_KEY, requireCaller, requireSelf } from "../src/caller.mjs";
import { keyFor } from "./keys.mjs";

// Cloudflare の中にしかないモジュールを、同じ形のクラスで置き換える。
const base = "constructor(ctx, env) { this.ctx = ctx; this.env = env; }";
const shim = `data:text/javascript,${encodeURIComponent(`export class WorkerEntrypoint { ${base} } export class DurableObject { ${base} }`)}`;
const hook = `export const resolve = (name, context, next) =>
  name === "cloudflare:workers" ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : next(name, context);`;
register(`data:text/javascript,${encodeURIComponent(hook)}`);

const FOLDERS = ["autoconfig", "bot", "cf", "cf-account", "cf-data", "cf-workers", "dns", "gateway", "mail", "register"];
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
// 設定ファイルのコメントは、行の先頭からのものだけである。
const configOf = (folder) => JSON.parse(read(`../${folder}/wrangler.jsonc`).replace(/^\s*\/\/.*$/gm, ""));
const WORKERS = await Promise.all(
  FOLDERS.map(async (folder) => ({ folder, config: configOf(folder), module: await import(`../${folder}/index.mjs`) })),
);
const NAMES = WORKERS.map(({ config }) => config.name);
const REFUSED = /^Error: 呼び出し元を確かめられなかったので、受け付けなかった$/;
const secretOf = (worker) => worker.toUpperCase().replaceAll("-", "_");

// 入り口ごとの、呼んでよい Worker。self は、その Worker 自身。
const ALLOWED = {
  "pami Internal.definitions": ["pami-mail", "pami-mail-register"],
  "pami Internal.applicant": ["pami-mail-register"],
  "pami Internal.report": ["pami-mail", "pami-mail-register"],
  "pami Cloudflare.definitions": ["pami-cf", "pami-cf-account", "pami-cf-data", "pami-cf-workers", "pami-dns"],
  "pami Cloudflare.applicant": ["pami-cf-workers"],
  "pami Cloudflare.report": ["pami-cf"],
  "pami-cf Names.load": ["self"],
  "pami-cf Names.save": ["self"],
  "pami-cf-account Tokens.issue": ["pami-cf-workers"],
  "pami-cf-account Tokens.prune": ["pami-cf-workers"],
  "pami-cf-data Reflect.reflect": ["pami-cf"],
  "pami-cf-data Reflect.cleanup": ["pami-cf"],
  "pami-cf-workers Manager.reflect": ["self"],
  "pami-cf-workers Manager.cleanup": ["self"],
  "pami-cf-workers Manager.placed": ["self"],
  "pami-cf-workers Manager.pending": ["self"],
  "pami-cf-workers Manager.submitSecret": ["self"],
  "pami-cf-workers Manager.issueView": ["self"],
  "pami-cf-workers Reflect.reflect": ["pami-cf"],
  "pami-cf-workers Reflect.cleanup": ["pami-cf"],
  "pami-cf-workers Reflect.placed": ["pami-cf"],
  "pami-cf-workers Requests.pending": ["pami-bot"],
  "pami-cf-workers Requests.submitSecret": ["pami-bot"],
  "pami-cf-workers Requests.issueView": ["pami-bot"],
  "pami-dns Dns.sync": ["pami-mail"],
  "pami-dns Records.check": ["pami-cf"],
  "pami-dns Records.reflect": ["pami-cf"],
  "pami-mail-register Registrar.sync": ["self"],
  "pami-mail-register Registrar.pending": ["self"],
  "pami-mail-register Registrar.submitPassword": ["self"],
  "pami-mail-register Registrar.issueAdmin": ["self"],
  "pami-mail-register Registrar.adminOverdue": ["self"],
  "pami-mail-register Requests.pending": ["pami-bot"],
  "pami-mail-register Requests.submitPassword": ["pami-bot"],
  "pami-mail-register Requests.issueAdmin": ["pami-bot"],
  "pami-mail-register Requests.adminOverdue": ["pami-bot"],
};

// 外から呼べるメソッドの一覧を、コードから作る。alarm は Cloudflare が呼ぶので、除く。
const METHODS = WORKERS.flatMap(({ config, module }) =>
  Object.entries(module)
    .filter(([name]) => name !== "default")
    .flatMap(([name, Class]) =>
      Object.getOwnPropertyNames(Class.prototype)
        .filter((method) => method !== "constructor" && method !== "alarm")
        .map((method) => ({ worker: config.name, Class, method, label: `${config.name} ${name}.${method}` })),
    ),
);

// すべての鍵を置いた環境。鍵のほかには、何も置かない。
const allKeys = (worker) => ({
  KEY_SELF: keyFor(worker, "self"),
  ...Object.fromEntries(NAMES.flatMap((name) => [
    [`KEY_FROM_${secretOf(name)}`, keyFor(name, worker)],
    [`KEY_TO_${secretOf(name)}`, keyFor(worker, name)],
  ])),
});
// 鍵は、最後の引数に置く。断られたかどうかと、保存領域に触ったかどうかを返す。
async function call({ Class, method }, env, key) {
  let touched = false;
  const storage = new Proxy({}, { get: () => ((touched = true), async () => undefined) });
  const target = new Class({ storage }, env);
  const args = Array(target[method].length).fill("x");
  args[args.length - 1] = key;
  try {
    await target[method](...args);
    return { refused: false, touched };
  } catch (error) {
    return { refused: REFUSED.test(String(error)), touched };
  }
}

test("比べ方: 同じ鍵だけを通す。鍵がないか、短いときは、必ず断る", async () => {
  const good = "k".repeat(MIN_KEY);
  await requireCaller({ KEY_FROM_PAMI_CF: good }, ["pami-cf"], good);
  await requireCaller({ KEY_FROM_PAMI_CF: good }, ["pami-mail", "pami-cf"], good);
  await requireSelf({ KEY_SELF: good }, good);
  for (const key of [undefined, null, "", "x", `${good}k`, good.slice(1), good.toUpperCase(), [good], { toString: () => good }]) {
    await assert.rejects(requireCaller({ KEY_FROM_PAMI_CF: good }, ["pami-cf"], key), REFUSED);
    await assert.rejects(requireSelf({ KEY_SELF: good }, key), REFUSED);
  }
  // 置かれている側が、ない、空、短い、文字列でない。同じ値を渡しても断る。
  for (const secret of [undefined, null, "", "k".repeat(MIN_KEY - 1), [good]]) {
    await assert.rejects(requireCaller({ KEY_FROM_PAMI_CF: secret }, ["pami-cf"], secret), REFUSED);
    await assert.rejects(requireSelf({ KEY_SELF: secret }, secret), REFUSED);
  }
  // ほかの組の鍵は、通さない。
  await assert.rejects(requireCaller({ KEY_FROM_PAMI_CF: good, KEY_FROM_PAMI_BOT: "b".repeat(64) }, ["pami-bot"], good), REFUSED);
  assert.equal(keyTo({ KEY_TO_PAMI_MAIL_REGISTER: good }, "pami-mail-register"), good);
});

test("入り口: 外から呼べるメソッドを、すべて一覧に載せてある", () => {
  assert.deepEqual(METHODS.map(({ label }) => label).sort(), Object.keys(ALLOWED).sort());
});

test("入り口: 鍵なし、違う鍵、鍵の未設定を断る。断るときは、保存領域に触らない", async () => {
  for (const item of METHODS) {
    const env = allKeys(item.worker);
    const short = Object.fromEntries(Object.keys(env).map((name) => [name, "short"]));
    const empty = Object.fromEntries(Object.keys(env).map((name) => [name, ""]));
    for (const [what, given, key] of [
      ["鍵なし", env, undefined],
      ["違う鍵", env, "z".repeat(64)],
      ["未設定", {}, undefined],
      ["未設定", {}, "z".repeat(64)],
      ["空", empty, ""],
      ["短い", short, "short"],
    ]) {
      assert.deepEqual(await call(item, given, key), { refused: true, touched: false }, `${item.label}: ${what}`);
    }
  }
});

test("入り口: 決めた Worker の鍵だけを通す", async () => {
  for (const item of METHODS) {
    for (const caller of ["self", ...NAMES]) {
      const key = caller === "self" ? keyFor(item.worker, "self") : keyFor(caller, item.worker);
      const { refused } = await call(item, allKeys(item.worker), key);
      assert.equal(refused, !ALLOWED[item.label].includes(caller), `${item.label}: ${caller}`);
    }
  }
});

test("設定: Service bindings と、鍵の名前と、Cloudflare の定義がそろっている", () => {
  const expected = new Map(NAMES.map((name) => [name, new Set()]));
  for (const { config } of WORKERS) {
    if (config.durable_objects) expected.get(config.name).add("KEY_SELF");
    for (const { service, props } of config.services ?? []) {
      assert.equal(props, undefined);
      expected.get(config.name).add(`KEY_TO_${secretOf(service)}`);
      expected.get(service).add(`KEY_FROM_${secretOf(config.name)}`);
    }
  }
  const { workers } = JSON.parse(read("../../cloudflare/projects/pami.json"));
  for (const { config } of WORKERS) {
    const names = [...expected.get(config.name)].sort();
    assert.deepEqual(config.secrets?.required ?? [], names, config.name);
    assert.deepEqual(Object.keys(workers[config.name].secrets).filter((name) => name.startsWith("KEY_")), names, config.name);
  }
  // 使っていない入り口も、許す組の一覧に残さない。
  for (const [label, callers] of Object.entries(ALLOWED)) {
    const worker = label.split(" ")[0];
    for (const caller of callers) {
      assert.ok(expected.get(worker).has(caller === "self" ? "KEY_SELF" : `KEY_FROM_${secretOf(caller)}`), label);
    }
  }
});
