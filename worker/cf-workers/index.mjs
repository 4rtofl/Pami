// Worker を書く Worker（pami-cf-workers）の入り口。中身は ../src/cf-workers.mjs にある。

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller, requireSelf } from "../src/caller.mjs";
import { createCfWorkers } from "../src/cf-workers.mjs";

const stub = (env) => env.MANAGER.get(env.MANAGER.idFromName("cloudflare"));

// 状態は、1 つの Durable Object に置く。書き換える処理が、1 つずつ順に進む。
// ほかの Worker からも直接呼べるので、どのメソッドも、この Worker だけが持つ鍵で、呼び出し元を確かめる。
export class Manager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.workers = createCfWorkers();
  }
  async reflect(sha, key) {
    await requireSelf(this.env, key);
    return this.workers.reflect(this.ctx.storage, this.env, sha);
  }
  async cleanup(sha, key) {
    await requireSelf(this.env, key);
    return this.workers.cleanup(this.ctx.storage, this.env, sha);
  }
  async placed(key) {
    await requireSelf(this.env, key);
    return this.workers.placed(this.ctx.storage);
  }
  async pending(githubId, key) {
    await requireSelf(this.env, key);
    return this.workers.pending(this.ctx.storage, this.env, githubId);
  }
  async submitSecret(githubId, id, value, key) {
    await requireSelf(this.env, key);
    return this.workers.submitSecret(this.ctx.storage, this.env, githubId, id, value);
  }
  async issueView(githubId, id, key) {
    await requireSelf(this.env, key);
    return this.workers.issueView(this.ctx.storage, this.env, githubId, id);
  }
}

// 外からの接続は受けない。
export default { fetch: () => new Response("not found", { status: 404 }) };

// 反映の進行役だけが呼べる入り口。最後の引数は、呼び出し元を確かめる鍵。
export class Reflect extends WorkerEntrypoint {
  async reflect(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return stub(this.env).reflect(sha, this.env.KEY_SELF);
  }
  async cleanup(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return stub(this.env).cleanup(sha, this.env.KEY_SELF);
  }
  async placed(key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return stub(this.env).placed(this.env.KEY_SELF);
  }
}

// PamiBot だけが呼べる入り口。申請者は、GitHub のアカウントの ID で見分ける。最後の引数は、呼び出し元を確かめる鍵。
export class Requests extends WorkerEntrypoint {
  async pending(githubId, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).pending(githubId, this.env.KEY_SELF);
  }
  async submitSecret(githubId, id, value, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).submitSecret(githubId, id, value, this.env.KEY_SELF);
  }
  async issueView(githubId, id, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).issueView(githubId, id, this.env.KEY_SELF);
  }
}
