// DNS 専用の Worker（pami-dns）の入り口。中身は ../src/dns.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { createDns } from "../src/dns.mjs";

const dns = createDns();

// 外からの接続は受けない。届いても、何もしない。
export default {
  fetch: () => new Response("not found", { status: 404 }),
};

// メールの反映の Worker（pami-mail）だけが呼べる入り口。
export class Dns extends WorkerEntrypoint {
  sync(request) {
    return dns.sync(this.env, request);
  }
}
