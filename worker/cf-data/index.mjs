// D1、KV、Queue、R2、Vectorize を書く Worker（pami-cf-data）の入り口。中身は ../src/cf-data.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createCfData } from "../src/cf-data.mjs";

const data = createCfData();

// 外からの接続は受けない。
export default { fetch: () => new Response("not found", { status: 404 }) };

// 反映の進行役だけが呼べる入り口。
export class Reflect extends WorkerEntrypoint {
  reflect(sha) {
    requireCaller(this.ctx, ["pami-cf"]);
    return data.reflect(this.env, sha);
  }
  cleanup(sha) {
    requireCaller(this.ctx, ["pami-cf"]);
    return data.cleanup(this.env, sha);
  }
}
