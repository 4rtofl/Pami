// メールの登録用の Worker（pami-mail-register）の入り口。中身は ../src/register.mjs にある。

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { createRegistrar } from "../src/register.mjs";

const registrar = createRegistrar();
// 状態は、1 つの Durable Object に置く。処理が 1 つずつ順に進み、失効の時刻に確実に起こされる。
const stub = (env) => env.REGISTRAR.get(env.REGISTRAR.idFromName("mail"));

export class Registrar extends DurableObject {
  sync(attempts) {
    return registrar.sync(this.ctx.storage, this.env, attempts);
  }
  pending(githubId) {
    return registrar.pending(this.ctx.storage, this.env, githubId);
  }
  submitPassword(githubId, password) {
    return registrar.submitPassword(this.ctx.storage, this.env, githubId, password);
  }
  issueAdmin(githubId) {
    return registrar.issueAdmin(this.ctx.storage, this.env, githubId);
  }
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
        const again = await stub(env).sync(message.attempts ?? 1);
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

// PermissionBot だけが呼べる入り口。申請者は、GitHub のアカウントの ID で見分ける。
export class Requests extends WorkerEntrypoint {
  pending(githubId) {
    return stub(this.env).pending(githubId);
  }
  submitPassword(githubId, password) {
    return stub(this.env).submitPassword(githubId, password);
  }
  issueAdmin(githubId) {
    return stub(this.env).issueAdmin(githubId);
  }
}
