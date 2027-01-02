// Cloudflare の反映の進行役（pami-cf）。照合もする。
//
// - 持っている鍵は、読み取りだけ。書き込みは、pami-cf-data と pami-cf-workers と pami-dns に頼む。渡すのは、合図だけである。
//   合図には、見た main のコミットを添える。main が先に進んでいたら、書き込む側は何もしない。次の合図が届くためである。
// - main に定義が入ったとき（apply）は、反映してから照合する。1時間ごと（reconcile）は、照合だけをする。
// - 結果に書くのは、リソースの種類と名前だけ。ID と値は書かない。

import { pendingRemovals, reconcile, rememberNames, removalProblem } from "../../tools/lib/cloudflare/plan.mjs";
import { readDataState, readState } from "../../tools/lib/cloudflare/state.mjs";
import { loadDefinitions } from "../../tools/lib/repo.mjs";
import { keyTo } from "./caller.mjs";
import { cloudflareApi } from "./cf-common.mjs";

// wrangler.jsonc の max_retries（2）に 1 を足した数。
const MAX_ATTEMPTS = 3;
const notice = (lines) => ["Cloudflare の照合で、知らせることが見つかりました。", "", ...lines, ""].join("\n");
const bullets = (items) => items.map((item) => `- ${item}`);

export function createCf(deps = {}) {
  const makeApi = deps.api ?? cloudflareApi;

  // 作る、つなぐ、外す、消す。前の段階で失敗があれば、外す操作と消す操作には進まない。
  // DNS のレコードは、最後に反映する。ホスト名を外したあとで、同じ名前のレコードを作れるようにするためである。
  // ほかの失敗があっても止めない。止めると、消し残したレコードのためにホスト名を付けられない失敗が、直らなくなる。
  async function reflect(env, sha, cloudflare) {
    const lines = [];
    let failed = false;
    const steps = [
      ["D1、KV、キュー、R2、Vectorize を作る", false, () => env.DATA.reflect(sha, keyTo(env, "pami-cf-data"))],
      ["Worker を作る、直す", false, () => env.WORKERS.reflect(sha, keyTo(env, "pami-cf-workers"))],
      ["Worker を消す、外す", true, () => env.WORKERS.cleanup(sha, keyTo(env, "pami-cf-workers"))],
      ["D1、KV、キュー、R2、Vectorize を消す", true, () => env.DATA.cleanup(sha, keyTo(env, "pami-cf-data"))],
    ];
    for (const [title, removes, run] of steps) {
      if (removes && failed) {
        lines.push("- 途中で失敗があったので、残りの外す操作と消す操作は、行わなかった");
        break;
      }
      try {
        const result = await run();
        if (result.moved) return { moved: true, failed: false, lines };
        failed ||= result.failed;
        lines.push(...result.lines);
      } catch (error) {
        failed = true;
        lines.push(`- ${title}: 失敗した（${error.message}）`);
      }
    }
    if (cloudflare.dns !== null) {
      try {
        const result = await env.DNS.reflect(sha, keyTo(env, "pami-dns"));
        if (result.moved) return { moved: true, failed: false, lines };
        failed ||= result.failed;
        lines.push(...result.lines);
      } catch (error) {
        failed = true;
        lines.push(`- DNS のレコードを直す: 失敗した（${error.message}）`);
      }
    }
    return { moved: false, failed, lines };
  }

  // DNS のレコードの照合。DNS を読む鍵も、pami-dns だけが持つ。
  async function checkDns(env, sha, cloudflare) {
    if (cloudflare.dns === null) return { moved: false, failed: false, notices: [], pending: [] };
    try {
      return await env.DNS.check(sha, keyTo(env, "pami-dns"));
    } catch (error) {
      return { moved: false, failed: true, notices: [`DNS のレコードを照合できなかった（${error.message}）`], pending: [] };
    }
  }

  async function run(env, memory, mode, attempts) {
    const { sha, files } = await env.PAMI.definitions(keyTo(env, "pami"));
    // main に入ったときだけ、結果をコミットに残す。
    const report = (kind, conclusion, title, lines, issue) =>
      env.PAMI.report(
        {
          sha,
          check: mode === "apply" ? { kind, conclusion, title, summary: lines.join("\n") } : undefined,
          issue,
        },
        keyTo(env, "pami"),
      );

    const { errors, model } = loadDefinitions(new Map(files));
    if (errors.length > 0) {
      const lines = ["定義ファイルに誤りがあるので、反映しなかった。", "", ...bullets(errors)];
      await report("apply", "failure", "反映しなかった", lines, notice(lines));
      return false;
    }
    const { cloudflare } = model;
    if (cloudflare === null || !env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
      await report("apply", "neutral", "反映しなかった", [
        cloudflare === null ? "Cloudflare の定義がないので、反映しなかった。" : "Cloudflare の鍵がまだ置かれていないので、反映しなかった。",
      ]);
      return false;
    }
    const api = makeApi(env);

    if (mode === "apply") {
      // 消す数は、種類をまたいで、はじめに数える。超えていたら、何も始めない。
      const [data, workers] = await Promise.all([readDataState(api), api.workers()]);
      const problem = removalProblem(cloudflare, pendingRemovals(cloudflare, { ...data, workers }));
      if (problem) {
        const lines = [`${problem}ので、反映を止めた。`];
        await report("apply", "failure", "反映を止めた", lines, notice(lines));
        return false;
      }
      const result = await reflect(env, sha, cloudflare);
      if (result.moved) {
        await report("apply", "neutral", "次の合図で反映する", ["途中で main が進んだので、止めた。続きは、次の合図で反映する。", "", ...result.lines]);
        return false;
      }
      const again = result.failed && attempts < MAX_ATTEMPTS;
      const lines = result.lines.length > 0 ? ["反映の結果:", "", ...result.lines] : ["することは、なかった。"];
      await report(
        "apply",
        result.failed ? "failure" : "success",
        result.failed ? "失敗がある" : result.lines.length > 0 ? "反映の結果" : "することはない",
        lines,
        // もう一度試すあいだは、Issue に書かない。
        result.failed && !again ? notice(result.lines.filter((line) => line.includes("失敗した") || line.includes("なかった"))) : undefined,
      );
      if (again) return true;
    }

    const [state, placed, names, dns] = await Promise.all([
      readState(api, cloudflare),
      env.WORKERS.placed(keyTo(env, "pami-cf-workers")),
      memory.load(),
      checkDns(env, sha, cloudflare),
    ]);
    const { notices, pending } = reconcile(cloudflare, state, { placed, names });
    await memory.save(rememberNames(cloudflare, state, names));
    // main が進んでいれば、次の合図で照合する。
    if (dns.moved) return false;
    // 読めなかったドメインがあれば、時間を置いてやり直す。それでもだめなら、読めなかったことを知らせる。
    if (dns.failed && attempts < MAX_ATTEMPTS) return true;
    notices.push(...dns.notices);
    pending.push(...dns.pending);
    const lines = [
      ...(notices.length > 0 ? ["知らせること:", "", ...bullets(notices), ""] : ["定義にないものは、見つからなかった。", ""]),
      ...(pending.length > 0 ? ["まだ反映されていないもの:", "", ...bullets(pending)] : []),
    ];
    await report(
      "check",
      notices.length > 0 ? "neutral" : "success",
      notices.length > 0 ? `知らせることが ${notices.length} 件ある` : "食い違いはない",
      lines,
      notices.length > 0 ? notice(bullets(notices)) : undefined,
    );
    return false;
  }

  return {
    async scheduled(_controller, env) {
      await env.CLOUDFLARE.send({ type: "reconcile" });
    },

    // memory は、リソースの名前と ID の対応を覚える場所（load と save を持つ）。
    async queue(batch, env, memory) {
      for (const message of batch.messages) {
        const type = message.body?.type;
        if (type !== "apply" && type !== "reconcile") {
          console.error("知らない種類の仕事なので、捨てた。");
          message.ack();
          continue;
        }
        try {
          const again = await run(env, memory, type, message.attempts ?? 1);
          if (again) message.retry({ delaySeconds: 300 });
          else message.ack();
        } catch (error) {
          // ログには、誤りの文面だけを書く。文面には、ID も値も入れていない。
          console.error(`${type}: ${error.message}`);
          message.retry({ delaySeconds: 60 });
        }
      }
    },
  };
}
