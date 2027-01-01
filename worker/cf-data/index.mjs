// D1、KV、Queue、R2、Vectorize を書く Worker（pami-cf-data）の入り口。中身は ../src/cf-data.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createCfData } from "../src/cf-data.mjs";

const data = createCfData();

// 外からの接続は受けない。
export default { fetch: () => new Response("not found", { status: 404 }) };

// 反映の進行役だけが呼べる入り口。最後の引数は、呼び出し元を確かめる鍵。
export class Reflect extends WorkerEntrypoint {
  async reflect(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return data.reflect(this.env, sha);
  }
  async cleanup(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return data.cleanup(this.env, sha);
  }
}
