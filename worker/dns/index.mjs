// DNS 専用の Worker（pami-dns）の入り口。中身は ../src/dns.mjs にある。

import { WorkerEntrypoint } from "cloudflare:workers";
import { requireCaller } from "../src/caller.mjs";
import { createDnsRecords } from "../src/dns-records.mjs";
import { createDns } from "../src/dns.mjs";

const dns = createDns();
const records = createDnsRecords();

// 外からの接続は受けない。届いても、何もしない。
export default {
  fetch: () => new Response("not found", { status: 404 }),
};

// メールの反映の Worker（pami-mail）だけが呼べる入り口。最後の引数は、呼び出し元を確かめる鍵。
export class Dns extends WorkerEntrypoint {
  async sync(request, key) {
    await requireCaller(this.env, ["pami-mail"], key);
    return dns.sync(this.env, request);
  }
}

// Cloudflare の反映の進行役（pami-cf）だけが呼べる入り口。Org のドメインの、一般のレコードを扱う。
// 渡されるのは、合図（main のコミット）だけ。最後の引数は、呼び出し元を確かめる鍵。
export class Records extends WorkerEntrypoint {
  async reflect(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return records.reflect(this.env, sha);
  }
  async check(sha, key) {
    await requireCaller(this.env, ["pami-cf"], key);
    return records.check(this.env, sha);
  }
}
