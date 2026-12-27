// 受付の Worker（pami）の入り口。中身は ../src/gateway.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { createGateway } from "../src/gateway.mjs";

const gateway = createGateway();

// 外から届くもの（GitHub の Webhook）と、キュー。
export default {
  fetch: (request, env) => gateway.fetch(request, env),
  queue: (batch, env) => gateway.queue(batch, env),
};

// 反映の Worker（pami-mail）だけが呼べる入り口。外からは届かない。
export class Internal extends WorkerEntrypoint {
  definitions() {
    return gateway.definitions(this.env);
  }
  report(result) {
    return gateway.report(this.env, result);
  }
}
