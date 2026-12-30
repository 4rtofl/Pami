// Cloudflare の反映の進行役（pami-cf）の入り口。中身は ../src/cf.mjs にある。

import { DurableObject } from "cloudflare:workers";
import { createCf } from "../src/cf.mjs";

const cf = createCf();
const memory = (env) => env.NAMES.get(env.NAMES.idFromName("cloudflare"));

// リソースの名前と ID の対応を覚える。名前が変わったことを見つけるために使う。
export class Names extends DurableObject {
  async load() {
    return (await this.ctx.storage.get("names")) ?? {};
  }
  async save(names) {
    await this.ctx.storage.put("names", names);
  }
}

// 外からの接続は受けない。キューの合図と、1時間ごとの起動で動く。
export default {
  fetch: () => new Response("not found", { status: 404 }),
  scheduled: (controller, env) => cf.scheduled(controller, env),
  queue: (batch, env) => cf.queue(batch, env, memory(env)),
};
