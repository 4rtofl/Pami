// Worker を書く Worker（pami-cf-workers）の入り口。中身は ../src/cf-workers.mjs にある。

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createCfWorkers } from "../src/cf-workers.mjs";

const stub = (env) => env.MANAGER.get(env.MANAGER.idFromName("cloudflare"));

// 状態は、1 つの Durable Object に置く。書き換える処理が、1 つずつ順に進む。
export class Manager extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.workers = createCfWorkers();
  }
  reflect(sha) {
    return this.workers.reflect(this.ctx.storage, this.env, sha);
  }
  cleanup(sha) {
    return this.workers.cleanup(this.ctx.storage, this.env, sha);
  }
  placed() {
    return this.workers.placed(this.ctx.storage);
  }
  pending(githubId) {
    return this.workers.pending(this.ctx.storage, this.env, githubId);
  }
  submitSecret(githubId, id, value) {
    return this.workers.submitSecret(this.ctx.storage, this.env, githubId, id, value);
  }
  issueView(githubId, id) {
    return this.workers.issueView(this.ctx.storage, this.env, githubId, id);
  }
}

// 外からの接続は受けない。
export default { fetch: () => new Response("not found", { status: 404 }) };

// 反映の進行役だけが呼べる入り口。
export class Reflect extends WorkerEntrypoint {
  reflect(sha) {
    requireCaller(this.ctx, ["pami-cf"]);
    return stub(this.env).reflect(sha);
  }
  cleanup(sha) {
    requireCaller(this.ctx, ["pami-cf"]);
    return stub(this.env).cleanup(sha);
  }
  placed() {
    requireCaller(this.ctx, ["pami-cf"]);
    return stub(this.env).placed();
  }
}

// PamiBot だけが呼べる入り口。申請者は、GitHub のアカウントの ID で見分ける。
export class Requests extends WorkerEntrypoint {
  pending(githubId) {
    requireCaller(this.ctx, ["pami-bot"]);
    return stub(this.env).pending(githubId);
  }
  submitSecret(githubId, id, value) {
    requireCaller(this.ctx, ["pami-bot"]);
    return stub(this.env).submitSecret(githubId, id, value);
  }
  issueView(githubId, id) {
    requireCaller(this.ctx, ["pami-bot"]);
    return stub(this.env).issueView(githubId, id);
  }
}
