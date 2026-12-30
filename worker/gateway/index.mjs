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
export class Internal extends WorkerEntrypoint {
  definitions() {
    return gateway.definitions(this.env);
  }
  applicant(request) {
    return gateway.applicant(this.env, request);
  }
  report(result) {
    return gateway.report(this.env, result);
  }
}

// Cloudflare の Worker だけが呼べる入り口。呼び出し元は、バインディングの props で確かめる。
export class Cloudflare extends WorkerEntrypoint {
  definitions() {
    requireCaller(this.ctx, ["pami-cf", "pami-cf-account", "pami-cf-data", "pami-cf-workers"]);
    return gateway.cloudflareDefinitions(this.env);
  }
  applicant(request) {
    requireCaller(this.ctx, ["pami-cf-workers"]);
    return gateway.cloudflareApplicant(this.env, request);
  }
  report(result) {
    requireCaller(this.ctx, ["pami-cf"]);
    return gateway.cloudflareReport(this.env, result);
  }
}
