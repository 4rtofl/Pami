// DNS 専用の Worker（pami-dns）のうち、Org のドメインの一般のレコード（cloudflare/dns.json）を扱うところ。
//
// - 反映の進行役（pami-cf）からだけ呼ばれる。渡されるのは合図だけ。
//   何をするかは、main の定義と、Cloudflare の今のレコードを、自分で読んで決める。
// - 直すのと消すのは、この仕組みが作ったレコード（コメントが pami:dns のもの）だけ。
// - ドメインごとに進める。片方を読めないか、書けなくても、もう片方は続ける。
// - 結果に書くのは、レコードの種類と名前だけ。値と ID は書かない。

import {
  describeAction,
  describeRecord,
  planRecords,
  recordRemovalProblem,
  undefinedRecords,
  withoutRemovals,
  zoneOf,
} from "../../tools/lib/cloudflare/records.mjs";
import { isApply, MOVED, perform, readDefinitions } from "./cf-common.mjs";
import { CloudflareDns, findZoneId } from "./cloudflare.mjs";

export function createDnsRecords(deps = {}) {
  const fetchImpl = deps.fetch ?? ((...args) => fetch(...args));

  // ドメインごとに、今のレコードを読んで、計画を作る。読めなかったドメインには、error を入れる。
  function readZones(env, { cloudflare, mailSubdomains }) {
    const token = env.CLOUDFLARE_API_TOKEN;
    return Promise.all(
      cloudflare.account.zones.map(async (zone) => {
        try {
          if (!token) throw new Error("Cloudflare の鍵がまだ置かれていない");
          const client = new CloudflareDns({ token, zoneId: await findZoneId({ token, name: zone, fetchImpl }), fetchImpl });
          const records = await client.listAll();
          const wanted = cloudflare.dns.records.filter((record) => zoneOf(record.name, cloudflare.account.zones) === zone);
          return { zone, client, records, plan: planRecords({ zone, mailSubdomains, wanted, records }) };
        } catch (error) {
          return { zone, error };
        }
      }),
    );
  }

  async function prepare(env, sha) {
    const definitions = await readDefinitions(env);
    if (definitions.sha !== sha) return null;
    const { cloudflare, mailSubdomains } = definitions;
    return { cloudflare, mailSubdomains, zones: cloudflare.dns === null ? [] : await readZones(env, definitions) };
  }

  return {
    // 作る、直す、消す。
    async reflect(env, sha) {
      const ready = await prepare(env, sha);
      if (!ready) return MOVED;
      const { cloudflare, zones } = ready;
      const readable = zones.filter((item) => !item.error);
      // 読めないドメインがあれば、消す数を数えきれない。上限を確かめられないので、どのドメインでも消さない。
      const canRemove = readable.length === zones.length;
      // 消す数は、ドメインをまたいで、はじめに数える。超えていたら、何も始めない。
      const problem = recordRemovalProblem(
        cloudflare,
        readable.reduce((count, { plan }) => count + plan.clear.length + plan.remove.length, 0),
      );
      if (problem) return { moved: false, failed: true, lines: [`- ${problem}ので、DNS のレコードは直さなかった`] };

      const lines = [];
      let failed = false;
      for (const { zone, error, client, plan: whole } of zones) {
        if (error) {
          failed = true;
          lines.push(`- ドメイン ${zone} の DNS を読む: 失敗した（${error.message}）`);
          continue;
        }
        const { plan, removals, waiting } = canRemove ? { plan: whole, removals: 0, waiting: 0 } : withoutRemovals(whole, zone);
        if (removals > 0) {
          const text = waiting > 0 ? `消すレコード ${removals} 件と、そのあとに作る ${waiting} 件` : `消すレコード ${removals} 件`;
          lines.push(`- ドメイン ${zone} では、ほかに読めないドメインがあるので、${text}を、次の反映まで待つ`);
        }
        const step = async (actions) => {
          const result = await perform(
            actions.map((action) => ({ ...action, text: describeAction(action) })),
            {
              apply: isApply(env),
              work: async ({ op, id, record }) => {
                if (op === "create") await client.create(record);
                else if (op === "update") await client.update(id, record);
                else await client.remove(id);
              },
            },
          );
          lines.push(...result.lines);
          failed ||= result.failed;
          return !result.failed;
        };
        lines.push(...plan.conflicts.map((text) => `- ${text}`));
        // 前の段階で失敗があれば、そのドメインでは、先に進まない。
        const done = (await step(plan.clear)) && (await step(plan.write));
        if (done) await step(plan.remove);
        else lines.push(`- ドメイン ${zone} では、途中で失敗があったので、残りの DNS のレコードは直さなかった`);
      }
      return { moved: false, failed, lines };
    },

    // 照合。書き換えない。notices は人に知らせること、pending は次の反映で直ること。
    async check(env, sha) {
      const ready = await prepare(env, sha);
      if (!ready) return { ...MOVED, notices: [], pending: [] };
      const { cloudflare, mailSubdomains, zones } = ready;
      const notices = [];
      const pending = [];
      for (const { zone, error, records, plan } of zones) {
        if (error) {
          notices.push(`ドメイン ${zone} の DNS のレコードを、照合できなかった（${error.message}）`);
          continue;
        }
        notices.push(...plan.conflicts);
        notices.push(
          ...undefinedRecords(records, {
            zone,
            mailSubdomains,
            knownRecords: cloudflare.account.known_records ?? [],
            hostnames: Object.keys(cloudflare.hostnames),
          }),
        );
        for (const action of plan.write) pending.push(`${describeRecord(action)} が、${action.op === "create" ? "まだない" : "定義と違う"}`);
        for (const action of [...plan.clear, ...plan.remove]) pending.push(`${describeRecord(action)} が、まだ消えていない`);
      }
      return { moved: false, failed: zones.some((item) => item.error), notices, pending };
    },
  };
}
