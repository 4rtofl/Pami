// DNS 専用の Worker（pami-dns）のうち、メール用のレコードを扱うところ。一般のレコードは、dns-records.mjs が扱う。
//
// - Org のドメインの DNS を編集できる、Cloudflare の API トークンを持つ。持つのは、この Worker だけ。
// - 外からの接続は受けない。メールの反映の Worker だけが、sync を呼べる。
// - ここでできることは、サブドメインのメール用のレコード（MX、SPF、DKIM）を、作る、直す、消すことだけ。
//   MX と SPF の値は、4rtofl.org そのもののレコードから、この Worker が写す。頼む側は、値を決められない。
//   頼む側が決められるのは、サブドメインの名前と、DKIM の値だけ。
// - 4rtofl.org そのもののレコードと、手で作られたレコードは、書き換えない。

import { MAIL_DOMAIN } from "../../tools/lib/config.mjs";
import { checkRequest, describeDns, planDns } from "../../tools/lib/dns.mjs";
import { CloudflareDns } from "./cloudflare.mjs";

export function createDns(deps = {}) {
  const makeCloudflare =
    deps.cloudflare ?? ((env) => new CloudflareDns({ token: env.CLOUDFLARE_API_TOKEN, zoneId: env.CLOUDFLARE_ZONE_ID }));

  return {
    // request: { subdomains: [{ name, dkim: { hostname, content } か null }], apexDkim, remove, dryRun }
    // 返すもの: { lines, notices, failed }。どれも、サブドメインの名前とレコードの種類だけを書く。
    async sync(env, request) {
      const invalid = checkRequest(request, MAIL_DOMAIN);
      if (invalid) throw new Error(`DNS の反映を受け付けなかった（${invalid}）`);
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ZONE_ID) {
        const line = "- DNS: Cloudflare の鍵がまだ置かれていないので、直さなかった";
        return { lines: [line], notices: request.subdomains.length > 0 ? [line] : [], failed: request.subdomains.length > 0 };
      }

      const cloudflare = makeCloudflare(env);
      const records = [...(await cloudflare.list("MX")), ...(await cloudflare.list("TXT"))];
      const plan = planDns({
        records,
        zone: MAIL_DOMAIN,
        subdomains: request.subdomains,
        apexDkim: request.apexDkim ?? null,
        remove: request.remove === true,
      });
      const lines = [];
      const notices = plan.notices.map((notice) => `- DNS: ${notice}`);
      let failed = false;
      if (plan.errors.length > 0) {
        // 写す元がなければ、サブドメインがあるときだけ失敗にする。
        for (const error of plan.errors) lines.push(`- DNS: ${error}`);
        if (request.subdomains.length > 0) {
          notices.push(...lines);
          failed = true;
        }
        return { lines: request.subdomains.length > 0 ? lines : [], notices, failed };
      }

      for (const action of plan.actions) {
        let result = action;
        if (request.dryRun !== true) {
          try {
            if (action.op === "create") {
              await cloudflare.create(action.record);
              result = { ...action, outcome: "作った" };
            } else if (action.op === "update") {
              await cloudflare.update(action.id, action.record);
              result = { ...action, outcome: "値を直した" };
            } else if (action.op === "delete") {
              await cloudflare.remove(action.id);
              result = { ...action, outcome: "消した" };
            }
          } catch (error) {
            result = { ...action, outcome: "失敗した", error: error.message };
            failed = true;
          }
        }
        const line = `- ${describeDns(result)}`;
        lines.push(line);
        if (result.op === "skip" || result.outcome === "失敗した") notices.push(line);
      }
      return { lines, notices, failed };
    },
  };
}
