// Cloudflare の反映の進行役（pami-cf）の入り口。中身は ../src/cf.mjs にある。

import { DurableObject } from "cloudflare:workers";
import { requireSelf } from "../src/caller.mjs";
import { createCf } from "../src/cf.mjs";

const cf = createCf();
const memory = (env) => {
  const names = env.NAMES.get(env.NAMES.idFromName("cloudflare"));
  return { load: () => names.load(env.KEY_SELF), save: (value) => names.save(value, env.KEY_SELF) };
};

// リソースの名前と ID の対応を覚える。名前が変わったことを見つけるために使う。
// ほかの Worker からも直接呼べるので、どのメソッドも、この Worker だけが持つ鍵で、呼び出し元を確かめる。
export class Names extends DurableObject {
  async load(key) {
    await requireSelf(this.env, key);
    return (await this.ctx.storage.get("names")) ?? {};
  }
  async save(names, key) {
    await requireSelf(this.env, key);
    await this.ctx.storage.put("names", names);
  }
}

// 外からの接続は受けない。キューの合図と、1時間ごとの起動で動く。
export default {
  fetch: () => new Response("not found", { status: 404 }),
  scheduled: (controller, env) => cf.scheduled(controller, env),
  queue: (batch, env) => cf.queue(batch, env, memory(env)),
};
