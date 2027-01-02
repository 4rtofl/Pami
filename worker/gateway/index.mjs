// 受付の Worker（pami）の入り口。中身は ../src/gateway.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createGateway } from "../src/gateway.mjs";

const gateway = createGateway();

// 外から届くもの（GitHub の Webhook）と、キュー。
export default {
  fetch: (request, env) => gateway.fetch(request, env),
  queue: (batch, env) => gateway.queue(batch, env),
};

// 反映の Worker（pami-mail）と登録用の Worker（pami-mail-register）だけが呼べる入り口。外からは届かない。
// 最後の引数は、呼び出し元を確かめる鍵。
export class Internal extends WorkerEntrypoint {
  async definitions(key) {
    await requireCaller(this.env, ["pami-mail", "pami-mail-register"], key);
    return gateway.definitions(this.env);
  }
  async applicant(request, key) {
    await requireCaller(this.env, ["pami-mail-register"], key);
    return gateway.applicant(this.env, request);
  }
  async report(result, key) {
    await requireCaller(this.env, ["pami-mail", "pami-mail-register"], key);
    return gateway.report(this.env, result);
  }
}

// Cloudflare の Worker と、DNS 専用の Worker だけが呼べる入り口。最後の引数は、呼び出し元を確かめる鍵。
export class Cloudflare extends WorkerEntrypoint {
  async definitions(key) {
    await requireCaller(this.env, ["pami-cf", "pami-cf-account", "pami-cf-data", "pami-cf-workers", "pami-dns"], key);
    return gateway.cloudflareDefinitions(this.env);
  }
  async applicant(request, key) {
    await requireCaller(this.env, ["pami-cf-workers"], key);
    return gateway.cloudflareApplicant(this.env, request);
  }
  async report(result, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return gateway.cloudflareReport(this.env, result);
  }
}
