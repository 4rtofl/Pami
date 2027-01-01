// トークンを発行する Worker（pami-cf-account）の入り口。中身は ../src/cf-account.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createCfAccount } from "../src/cf-account.mjs";

const account = createCfAccount();

// 外からの接続は受けない。
export default { fetch: () => new Response("not found", { status: 404 }) };

// Worker を書く Worker（pami-cf-workers）だけが呼べる入り口。最後の引数は、呼び出し元を確かめる鍵。
export class Tokens extends WorkerEntrypoint {
  async issue(name, key) {
    await requireCaller(this.env, ["pami-cf-workers"], key);
    return account.issue(this.env, name);
  }
  async prune(key) {
    await requireCaller(this.env, ["pami-cf-workers"], key);
    return account.prune(this.env);
  }
}
