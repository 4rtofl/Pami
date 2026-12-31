// メールの登録用の Worker（pami-mail-register）の入り口。中身は ../src/register.mjs にある。

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller, requireSelf } from "../src/caller.mjs";
import { createRegistrar } from "../src/register.mjs";

const registrar = createRegistrar();
// 状態は、1 つの Durable Object に置く。処理が 1 つずつ順に進み、失効の時刻に確実に起こされる。
const stub = (env) => env.REGISTRAR.get(env.REGISTRAR.idFromName("mail"));

// ほかの Worker からも直接呼べるので、どのメソッドも、この Worker だけが持つ鍵で、呼び出し元を確かめる。
export class Registrar extends DurableObject {
  async sync(attempts, key) {
    await requireSelf(this.env, key);
    return registrar.sync(this.ctx.storage, this.env, attempts);
  }
  async pending(githubId, key) {
    await requireSelf(this.env, key);
    return registrar.pending(this.ctx.storage, this.env, githubId);
  }
  async submitPassword(githubId, password, key) {
    await requireSelf(this.env, key);
    return registrar.submitPassword(this.ctx.storage, this.env, githubId, password);
  }
  async issueAdmin(githubId, key) {
    await requireSelf(this.env, key);
    return registrar.issueAdmin(this.ctx.storage, this.env, githubId);
  }
  async adminOverdue(key) {
    await requireSelf(this.env, key);
    return registrar.adminOverdue(this.ctx.storage);
  }
  // 失効の予定の時刻に、Cloudflare が呼ぶ。鍵は渡せない。予定の時刻より前なら、何も変えない。
  alarm() {
    return registrar.alarm(this.ctx.storage, this.env);
  }
}

// 外からの接続は受けない。キューの合図（main に定義が入った）で動く。
export default {
  fetch: () => new Response("not found", { status: 404 }),

  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        const again = await stub(env).sync(message.attempts ?? 1, env.KEY_SELF);
        if (again) message.retry({ delaySeconds: 60 });
        else message.ack();
      } catch (error) {
        // ログには、誤りの文面だけを書く。文面には、アドレスも鍵も入れていない。
        console.error(`sync: ${error.message}`);
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};

// PamiBot だけが呼べる入り口。申請者は、GitHub のアカウントの ID で見分ける。最後の引数は、呼び出し元を確かめる鍵。
export class Requests extends WorkerEntrypoint {
  async pending(githubId, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).pending(githubId, this.env.KEY_SELF);
  }
  async submitPassword(githubId, password, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).submitPassword(githubId, password, this.env.KEY_SELF);
  }
  async issueAdmin(githubId, key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).issueAdmin(githubId, this.env.KEY_SELF);
  }
  async adminOverdue(key) {
    await requireCaller(this.env, ["pami-bot"], key);
    return stub(this.env).adminOverdue(this.env.KEY_SELF);
  }
}
